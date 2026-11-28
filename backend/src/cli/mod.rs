use std::{
    net::SocketAddr,
    sync::{Arc, OnceLock},
};

use axum_client_ip::ClientIpSource;
use clap::{CommandFactory, Parser, ValueEnum};
use clap_complete::Shell;
use validator::ValidationError;

use crate::proto::gtfs_realtime::workers::WorkerName;

static CLI_ARGS: OnceLock<Arc<Config>> = OnceLock::new();

#[derive(Debug, clap::Parser)]
#[clap(version)]
pub struct Config {
    #[clap(flatten)]
    pub global: GlobalConfig,

    #[clap(subcommand)]
    pub cmd: CliCommands,
}

impl Config {
    pub fn init() -> anyhow::Result<Arc<Self>> {
        CLI_ARGS
            .set(Arc::new(Self::parse()))
            .map(|()| Self::global())
            .map_err(|_| anyhow::anyhow!("Failed to initialize CLI args"))
    }

    pub fn global() -> Arc<Self> {
        CLI_ARGS.get().expect("CLI args not initialized").clone()
    }
}

#[derive(Debug, clap::Args)]
pub struct GlobalConfig {
    /// Dump shell completions to stdout
    #[arg(
        long,
        default_value = None,
        value_name = "SHELL",
        value_parser = hacky_dump_completions()
    )]
    pub dump_completions: Option<Shell>,

    /// The log level to use.
    ///
    /// Can be a comma-separated list of loggers and their levels.
    /// Eg. `zet_live=trace,request=debug,warn`
    #[clap(long, env = "LOG_LEVEL")]
    pub log_level: Option<String>,

    #[clap(flatten)]
    pub data_fetcher: DataFetcherConfig,
}

#[derive(Debug, clap::Args)]
pub struct DataFetcherConfig {
    /// The endpoint to fetch the data from.
    /// Must be a valid URL to a GTFS Realtime endpoint.
    ///
    /// @see <https://gtfs.org/documentation/realtime/reference/>
    #[clap(
        long,
        default_value = "https://www.zet.hr/gtfs-rt-protobuf",
        env = "ZI_DATA_FETCH_ENDPOINT"
    )]
    pub data_fetch_endpoint: url::Url,

    /// The interval at which the data is fetched/checked from the endpoint.
    /// Depends on the endpoint, but for the ZET GTFS-RT endpoint, it's updated about every 10 seconds.
    ///
    /// Accepts a duration in human-friendly format or ISO 8601.
    /// Eg. 2 seconds, 2 minutes, 1d, 3 months, PT2S, 4h, 5mins, 6s
    #[clap(
        long,
        value_parser = parse_span,
        default_value = "12 seconds",
        env = "ZI_DATA_FETCH_INTERVAL"
    )]
    pub data_fetch_interval: jiff::Span,

    /// The endpoint to fetch the schedule from.
    ///
    /// Should be a link to a zip file containing CSV files with schedule data about the GTFS feed.
    ///
    /// @see <https://gtfs.org/documentation/schedule/reference/>
    #[clap(
        long,
        default_value = "https://www.zet.hr/gtfs-scheduled/latest",
        env = "ZI_SCHEDULE_FETCH_ENDPOINT"
    )]
    pub schedule_fetch_endpoint: url::Url,

    /// The interval at which the data is fetched/checked from the endpoint.
    /// Depends on the endpoint, but for the ZET GTFS-RT endpoint, it's updated about every 10 seconds.
    ///
    /// Accepts a duration in human-friendly format or ISO 8601.
    /// Eg. 2 seconds, 2 minutes, 1d, 3 months, PT2S, 4h, 5mins, 6s
    #[clap(
        long,
        value_parser = parse_span,
        default_value = "2 minutes",
        env = "ZI_SCHEDULE_FETCH_INTERVAL"
    )]
    pub schedule_fetch_interval: jiff::Span,

    /// The GBFS auto-discovery endpoint (`gbfs.json`) to fetch bike-share data from.
    ///
    /// @see <https://gbfs.org/documentation/gbfs/v2.3>
    #[clap(
        long,
        default_value = "https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_hd/gbfs.json",
        env = "GBFS_FETCH_ENDPOINT"
    )]
    pub gbfs_fetch_endpoint: url::Url,

    /// The language code to use when resolving GBFS feed URLs from `gbfs.json`
    /// (e.g. `en`, `hr`, `de`). Falls back to the first available language if
    /// the requested one is not present.
    #[clap(long, default_value = "en", env = "GBFS_LANGUAGE")]
    pub gbfs_language: String,

    /// The minimum interval between GBFS fetches for a single feed. Each feed
    /// otherwise polls at half its advertised TTL (plus jitter); this acts as a
    /// floor to avoid hammering feeds that advertise a very small TTL.
    ///
    /// Accepts a duration in human-friendly format or ISO 8601.
    /// Eg. 2 seconds, 2 minutes, 1d, 3 months, PT2S, 4h, 5mins, 6s
    #[clap(
        long,
        value_parser = parse_span,
        default_value = "5 seconds",
        env = "GBFS_MIN_FETCH_INTERVAL"
    )]
    pub gbfs_min_fetch_interval: jiff::Span,
}

#[derive(Debug, clap::Subcommand)]
pub enum CliCommands {
    Server(Box<ServerConfig>),
    Worker(Box<WorkerConfig>),
}

#[derive(Debug, clap::Args)]
pub struct ServerConfig {
    /// The address to bind the server to.
    ///
    /// Should usually be either `0.0.0.0:$PORT` if you want to bind to all interfaces aka the public,
    /// or `127.0.0.1:$PORT` if you don't want to expose the server to the outside world.
    ///
    /// You can set the port to 0 to have the server pick a random available port.
    #[clap(long, env = "BIND_TO", default_value = "0.0.0.0:9011")]
    pub bind_to: SocketAddr,

    /// Disable the local realtime feed fetcher.
    #[arg(long, env = "DISABLE_REALTIME_FETCH")]
    pub disable_realtime_fetch: bool,

    /// Name of the local realtime worker. Defaults to the machine hostname.
    #[arg(long, env = "WORKER_NAME")]
    pub worker_name: Option<WorkerName>,

    /// Enable the protobuf ingest API and require this bearer key from workers.
    #[arg(long, env = "PROTOBUF_INGEST_API_KEY", hide_env_values = true, value_parser = IngestKeyParser)]
    pub protobuf_ingest_api_key: Option<IngestKey>,

    /// Address for the private protobuf ingest listener. Use a VPN address for remote workers.
    #[arg(
        long,
        env = "PROTOBUF_INGEST_BIND_TO",
        default_value = "127.0.0.1:9012"
    )]
    pub protobuf_ingest_bind_to: SocketAddr,

    /// The `PostgreSQL` database URL to use.
    ///
    /// Must be a libpq-style URL, e.g. `postgres://user:pass@host:5432/dbname`.
    /// Required: the server will not start without it.
    #[clap(long, env = "DATABASE_URL", value_parser = DatabaseUrl::try_from_string)]
    pub database_url: DatabaseUrl,

    /// The source to use for the client's IP address.
    ///
    /// This is used for logging and rate limiting.
    /// Should be set to `rightmost-x-forwarded-for` if the server is behind a reverse proxy
    #[clap(long, env = "IP_SOURCE", default_value_t = ClientIpSource::RightmostXForwardedFor)]
    pub ip_source: ClientIpSource,

    /// The bearer token required to access the admin API.
    ///
    /// If not set, the admin server will not be started.
    /// Also requires admin-bind-to to be set.
    #[clap(long, env = "ADMIN_KEY")]
    pub admin_key: Option<String>,

    /// The address to bind the admin server to.
    ///
    /// If not set, the admin server will not be started.
    /// Also requires admin-key to be set.
    ///
    /// Should usually be either `0.0.0.0:$PORT` if you want to bind to all interfaces aka the public,
    /// or `127.0.0.1:$PORT` if you don't want to expose the server to the outside world.
    ///
    /// You can set the port to 0 to have the server pick a random available port.
    #[clap(long, env = "ADMIN_BIND_TO")]
    pub admin_bind_to: Option<SocketAddr>,

    /// The public base URL of the application, used to build `OAuth2` redirect
    /// URIs (e.g. `https://zet-live.example.com`). Required when any auth
    /// provider is enabled in the admin page; if absent, user accounts are
    /// disabled entirely.
    #[clap(long, env = "APP_URL")]
    pub app_url: Option<url::Url>,

    /// Comma-separated list of extra frontend origins allowed as the OAuth
    /// popup `postMessage` target (which carries the session token). The
    /// `APP_URL` origin is always allowed automatically; this is only needed
    /// for split-origin setups (e.g. Vite on `http://localhost:5173` while the
    /// backend is on `:9011`).
    #[clap(long, env = "ALLOWED_FRONTEND_ORIGINS", value_delimiter = ',')]
    pub allowed_frontend_origins: Vec<String>,

    /// Session token lifetime in seconds.
    #[clap(long, env = "SESSION_MAX_AGE", default_value = "30 days")]
    pub session_max_age: jiff::Span,
}

#[derive(clap::Args)]
pub struct WorkerConfig {
    /// WebSocket origin of the central listener, such as `ws://10.0.0.1:9012`.
    /// Use `wss://` when central is behind a TLS proxy.
    #[arg(long, env = "WORKER_CENTRAL_URL", value_parser = parse_worker_central_url)]
    pub central_url: url::Url,

    /// Realtime feed URL for this worker. Defaults to the URL assigned by central.
    #[arg(long, env = "WORKER_REALTIME_URL", hide_env_values = true, value_parser = WorkerRealtimeUrlParser)]
    pub realtime_url: Option<url::Url>,

    /// Name of this worker on central. Defaults to the machine hostname.
    #[arg(long, env = "WORKER_NAME")]
    pub name: Option<WorkerName>,

    /// Bearer key configured on central.
    #[arg(long, env = "PROTOBUF_INGEST_API_KEY", hide_env_values = true, value_parser = IngestKeyParser)]
    pub protobuf_ingest_api_key: IngestKey,
}

impl std::fmt::Debug for WorkerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerConfig")
            .field("central_url", &self.central_url)
            .field("name", &self.name)
            .field("has_realtime_url_override", &self.realtime_url.is_some())
            .field("protobuf_ingest_api_key", &self.protobuf_ingest_api_key)
            .finish()
    }
}

#[derive(Clone)]
struct WorkerRealtimeUrlParser;

impl clap::builder::TypedValueParser for WorkerRealtimeUrlParser {
    type Value = url::Url;

    fn parse_ref(
        &self,
        _command: &clap::Command,
        _argument: Option<&clap::Arg>,
        value: &std::ffi::OsStr,
    ) -> Result<Self::Value, clap::Error> {
        value
            .to_str()
            .and_then(|value| url::Url::parse(value).ok())
            .filter(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.has_host()
                    && url.fragment().is_none()
            })
            .ok_or_else(|| {
                clap::Error::raw(
                    clap::error::ErrorKind::ValueValidation,
                    "Worker realtime URL must use HTTP or HTTPS and have a host and no fragment",
                )
            })
    }
}

#[derive(Clone)]
pub struct IngestKey(String);

impl IngestKey {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for IngestKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("IngestKey(<redacted>)")
    }
}

#[derive(Clone)]
struct IngestKeyParser;

impl clap::builder::TypedValueParser for IngestKeyParser {
    type Value = IngestKey;

    fn parse_ref(
        &self,
        _command: &clap::Command,
        _argument: Option<&clap::Arg>,
        value: &std::ffi::OsStr,
    ) -> Result<Self::Value, clap::Error> {
        let key = value
            .to_str()
            .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic()))
            .ok_or_else(|| {
                clap::Error::raw(
                    clap::error::ErrorKind::ValueValidation,
                    "Protobuf ingest API key must consist of visible ASCII characters",
                )
            })?;
        Ok(IngestKey(key.to_owned()))
    }
}

fn parse_worker_central_url(value: &str) -> Result<url::Url, &'static str> {
    let error = "Expected a ws:// or wss:// origin with a host and optional port";
    let url = url::Url::parse(value).map_err(|_| error)?;
    if !matches!(url.scheme(), "ws" | "wss")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(error);
    }
    Ok(url)
}

#[derive(Clone)]
pub struct DatabaseUrl(String);

impl std::fmt::Debug for DatabaseUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Redact userinfo to avoid leaking the password in debug logs.
        match url::Url::parse(&self.0) {
            Ok(mut url) => {
                let _ = url.set_password(None);
                let _ = url.set_username("");
                write!(f, "DatabaseUrl({})", url.as_str())
            }
            Err(_) => write!(f, "DatabaseUrl(<unparseable>)"),
        }
    }
}

impl DatabaseUrl {
    pub fn try_from_string(s: &str) -> Result<Self, String> {
        let url = url::Url::parse(s).map_err(|e| format!("Invalid database URL: {e}"))?;
        match url.scheme() {
            "postgres" | "postgresql" => Ok(Self(s.to_string())),
            other => Err(format!(
                "Invalid database URL scheme `{other}` (expected `postgres://` or `postgresql://`)"
            )),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for DatabaseUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[must_use]
fn hacky_dump_completions() -> impl clap::builder::TypedValueParser {
    move |s: &str| {
        let parsed = Shell::from_str(s, true);

        if let Ok(shell) = &parsed {
            let bin_name = std::env::current_exe()
                .map_err(|_e| ValidationError::new("Unknown application name"))?
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .ok_or_else(|| ValidationError::new("Unknown application name"))?;

            clap_complete::generate(
                *shell,
                &mut Config::command(),
                bin_name,
                &mut std::io::stdout(),
            );
            std::process::exit(0);
        }

        parsed
            .map(|_| ())
            .map_err(|_| ValidationError::new("Invalid shell"))
    }
}

fn parse_span(arg: &str) -> Result<jiff::Span, String> {
    arg.parse::<jiff::Span>().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use clap::Parser as _;

    use super::{Config, parse_worker_central_url};

    #[test]
    fn worker_central_url_accepts_ws_and_wss_origins() {
        for url in ["ws://10.0.0.1:9012", "wss://zet-live.example.org"] {
            assert!(parse_worker_central_url(url).is_ok(), "{url}");
        }
        for url in ["http://10.0.0.1:9012", "wss://zet-live.example.org/path"] {
            assert!(parse_worker_central_url(url).is_err(), "{url}");
        }
    }

    #[test]
    fn malformed_worker_key_is_redacted_in_cli_errors() {
        let key = "sensitive sample key";
        let error = Config::try_parse_from([
            "zet-live",
            "worker",
            "--central-url",
            "ws://127.0.0.1:9012",
            "--protobuf-ingest-api-key",
            key,
        ])
        .expect_err("malformed key rejected")
        .to_string();
        assert!(error.contains("visible ASCII"));
        assert!(!error.contains(key));
    }
}
