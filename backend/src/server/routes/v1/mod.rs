use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, LazyLock, OnceLock,
        atomic::{AtomicI64, AtomicU64, Ordering},
    },
    time::{Instant, SystemTime},
};

use _entity::{gbfs::GbfsStation, map_stop::MapStop};
use axum::{
    Router,
    extract::DefaultBodyLimit,
    routing::{delete, get, post},
};
use tokio::sync::{RwLock, broadcast, watch};
use tracing::{error, trace};

use self::{
    live_vehicles::{FeedContext, LiveVehicles, PreviousPosition},
    vehicle_tracker::VehicleTracker,
    ws::message::{Broadcast, Frame},
};
use crate::{
    admin::settings::GlobalNotice,
    database::Database,
    entity::util::to_f32,
    proto::{
        gbfs::fetcher::wait_for_gbfs_update,
        gtfs_realtime::{data::transit_realtime::FeedMessage, feed::subscribe_feed},
        gtfs_schedule::data::{
            geo::LatLng,
            stop_bearing::{Bearing, load_stop_bearings},
            trip_key,
        },
    },
};

mod _entity;
pub mod admin_notifications;
mod app;
pub mod auth;
mod capabilities;
mod feed;
mod feedback;
mod gbfs;
mod live_vehicles;
mod next_stop;
mod schedule;
mod settings;
mod snapshot;
mod vehicle_tracker;
mod vehicles;
pub mod ws;

pub fn create_v1_router() -> Router {
    let app_state = Arc::new(V1AppState::new());
    tokio::task::spawn(feed_listener(app_state.clone()));
    tokio::task::spawn(gbfs_listener(app_state.clone()));

    let _ = V1_APP_STATE.set(app_state.clone());

    Router::new()
        .route("/version", get(app::get_version))
        .route("/vehicles", get(vehicles::get_all))
        .route("/feed", get(feed::get_feed))
        .route("/ws", get(ws::cbor_handler))
        .route("/ws/protobuf", get(ws::protobuf_handler))
        .route("/gbfs/stations", get(gbfs::get_stations))
        .route("/capabilities", get(capabilities::get_capabilities))
        .route("/auth/{provider}/start", get(auth::start))
        // NOTE: `/auth/{provider}/callback` is registered in
        // `routes::create_router` with a longer (30 s) timeout, since it makes
        // two sequential outbound HTTPS calls to the provider.
        .route("/auth/logout", post(auth::logout))
        .route("/auth/link-ticket", post(auth::link_ticket))
        .route("/auth/transfer", post(auth::transfer))
        .route("/auth/me", get(auth::me))
        .route("/auth/sessions", get(auth::list_sessions))
        .route("/auth/sessions/revoke-all", post(auth::revoke_all_sessions))
        .route("/auth/sessions/{id}", delete(auth::delete_session))
        .route("/auth/identities/{provider}", delete(auth::unlink))
        .route("/auth/account", delete(auth::delete_account))
        .route("/auth/facebook/deletion", post(auth::facebook_deletion))
        .route(
            "/auth/facebook/deletion/status/{code}",
            get(auth::facebook_deletion_status),
        )
        .route(
            "/settings",
            get(settings::get_settings)
                .put(settings::put_settings)
                // Settings are a handful of booleans/short strings; cap well
                // below axum's 2 MB default to prevent DB bloat (2 MB × N users).
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/schedule/routes", get(schedule::get_routes))
        .route("/schedule/routes/{id}", get(schedule::get_route))
        .route("/schedule/stops", get(schedule::get_stops))
        .route("/schedule/stops/{id}", get(schedule::get_stop))
        .route("/schedule/simple-stops", get(schedule::get_simple_stops))
        .route("/schedule/stop-trips", get(schedule::get_stop_trips))
        .route(
            "/schedule/stop-departures",
            get(schedule::get_stop_departures),
        )
        .route("/schedule/trips", get(schedule::get_trips))
        .route("/schedule/trips/{id}", get(schedule::get_trip))
        .route("/schedule/shapes", get(schedule::get_shapes))
        .route("/schedule/shapes/{id}", get(schedule::get_shape))
        .route(
            "/schedule/shapes/for-trip/{id}",
            get(schedule::get_shape_for_trip),
        )
        .route(
            "/schedule/trip-info/{trip_id}",
            get(schedule::get_trip_info),
        )
        .route("/feedback", post(feedback::submit))
        .route("/feedback/mine", get(feedback::mine))
        .with_state(app_state)
}

/// `None` until the first broadcast of the entry.
type InitialStateData = Option<Frame>;
type InitialStateEntry = RwLock<InitialStateData>;
pub struct InitialState {
    vehicles: InitialStateEntry,
    active_stops: InitialStateEntry,
    notices: InitialStateEntry,
    gbfs_stations: InitialStateEntry,
    simple_stops: InitialStateEntry,
}
#[allow(dead_code)]
impl InitialState {
    pub fn new() -> Self {
        Self {
            vehicles: RwLock::new(None),
            active_stops: RwLock::new(None),
            notices: RwLock::new(None),
            gbfs_stations: RwLock::new(None),
            simple_stops: RwLock::new(None),
        }
    }

    pub async fn vehicles(&self) -> tokio::sync::RwLockReadGuard<'_, InitialStateData> {
        self.vehicles.read().await
    }

    pub async fn update_vehicles(&self, vehicles: Frame) {
        *self.vehicles.write().await = Some(vehicles);
    }

    pub async fn active_stops(&self) -> tokio::sync::RwLockReadGuard<'_, InitialStateData> {
        self.active_stops.read().await
    }

    pub async fn update_active_stops(&self, active_stops: Frame) {
        *self.active_stops.write().await = Some(active_stops);
    }

    pub async fn notices(&self) -> tokio::sync::RwLockReadGuard<'_, InitialStateData> {
        self.notices.read().await
    }

    pub async fn update_notices(&self, notices: Frame) {
        *self.notices.write().await = Some(notices);
    }

    pub async fn gbfs_stations(&self) -> tokio::sync::RwLockReadGuard<'_, InitialStateData> {
        self.gbfs_stations.read().await
    }

    pub async fn update_gbfs_stations(&self, gbfs_stations: Frame) {
        *self.gbfs_stations.write().await = Some(gbfs_stations);
    }

    pub async fn simple_stops(&self) -> tokio::sync::RwLockReadGuard<'_, InitialStateData> {
        self.simple_stops.read().await
    }

    pub async fn update_simple_stops(&self, simple_stops: Frame) {
        *self.simple_stops.write().await = Some(simple_stops);
    }
}

pub static INITIAL_STATE: LazyLock<Arc<InitialState>> =
    LazyLock::new(|| Arc::new(InitialState::new()));

static V1_APP_STATE: OnceLock<Arc<V1AppState>> = OnceLock::new();

pub async fn broadcast_notices(notices: &[GlobalNotice]) {
    let Ok(frame) = Broadcast::Notices(notices.to_vec()).into_frame() else {
        return;
    };

    // Stored even when empty: an emptied notice list is a real state that a
    // connection recovering from lag has to be told about.
    INITIAL_STATE.update_notices(frame.clone()).await;

    if let Some(state) = V1_APP_STATE.get() {
        state.send_transmission(Transmission::BroadcastToAll(frame));
    }
}

/// Tell every WS connection to re-evaluate and push its own feature-flag set.
pub fn broadcast_feature_flags_changed() {
    if let Some(state) = V1_APP_STATE.get() {
        state.flag_changes.send_replace(());
    }
}

async fn feed_listener(app_state: Arc<V1AppState>) {
    let mut feeds = subscribe_feed();
    let mut active_stops_cache = None;
    let mut vehicle_tracker = VehicleTracker::default();
    loop {
        let feed = feeds.borrow_and_update().clone();
        if let Some(feed) = feed {
            process_feed(
                app_state.clone(),
                feed,
                &mut active_stops_cache,
                &mut vehicle_tracker,
            )
            .await;
        }
        if feeds.changed().await.is_err() {
            return;
        }
    }
}

async fn gbfs_listener(app_state: Arc<V1AppState>) {
    broadcast_gbfs_snapshot(&app_state).await;
    loop {
        wait_for_gbfs_update().await;
        trace!("Got GBFS update on v1 router");
        broadcast_gbfs_snapshot(&app_state).await;
    }
}

async fn broadcast_gbfs_snapshot(app_state: &Arc<V1AppState>) {
    let stations = match fetch_gbfs_stations().await {
        Ok(stations) => stations,
        Err(e) => {
            error!(?e, "Failed to fetch GBFS stations");
            return;
        }
    };

    trace!(stations = stations.len(), "Building GBFS snapshot");

    let frame = match Broadcast::GbfsStations(stations).into_frame() {
        Ok(frame) => frame,
        Err(e) => {
            error!(?e, "Failed to serialize GBFS stations");
            return;
        }
    };

    let hash = frame.content_hash();
    if hash == LAST_GBFS_HASH.swap(hash, Ordering::Relaxed) {
        trace!("GBFS snapshot unchanged, skipping broadcast");
        return;
    }

    INITIAL_STATE.update_gbfs_stations(frame.clone()).await;

    app_state.send_transmission(Transmission::BroadcastToAll(frame));
}

async fn broadcast_simple_stops(app_state: &Arc<V1AppState>, stops: Vec<MapStop>) {
    let now = now_millis();
    if !stops.is_empty()
        && now.wrapping_sub(LAST_SIMPLE_STOPS_BROADCAST_MS.load(Ordering::Relaxed))
            < STOP_BROADCAST_INTERVAL_MS
    {
        return;
    }

    let frame = match Broadcast::SimpleStops(stops).into_frame() {
        Ok(frame) => frame,
        Err(e) => {
            error!(?e, "Failed to serialize simple stops");
            return;
        }
    };

    let hash = frame.content_hash();
    if hash == LAST_SIMPLE_STOPS_HASH.swap(hash, Ordering::Relaxed) {
        trace!("Simple stops unchanged, skipping broadcast");
        return;
    }

    LAST_SIMPLE_STOPS_BROADCAST_MS.store(now, Ordering::Relaxed);
    INITIAL_STATE.update_simple_stops(frame.clone()).await;

    app_state.send_transmission(Transmission::BroadcastToAll(frame));
}

async fn broadcast_active_stops(app_state: &Arc<V1AppState>, mut active_stop_ids: Vec<String>) {
    let now = now_millis();
    if !active_stop_ids.is_empty()
        && now.wrapping_sub(LAST_ACTIVE_STOPS_BROADCAST_MS.load(Ordering::Relaxed))
            < STOP_BROADCAST_INTERVAL_MS
    {
        return;
    }

    active_stop_ids.sort_unstable();

    let frame = match Broadcast::ActiveStops(active_stop_ids).into_frame() {
        Ok(frame) => frame,
        Err(e) => {
            error!(?e, "Failed to serialize active stops");
            return;
        }
    };

    let hash = frame.content_hash();
    if hash == LAST_ACTIVE_STOPS_HASH.swap(hash, Ordering::Relaxed) {
        trace!("Active stops unchanged, skipping broadcast");
        return;
    }

    LAST_ACTIVE_STOPS_BROADCAST_MS.store(now, Ordering::Relaxed);
    INITIAL_STATE.update_active_stops(frame.clone()).await;

    app_state.send_transmission(Transmission::BroadcastToAll(frame));
}

pub async fn fetch_gbfs_stations() -> Result<Vec<GbfsStation>, sqlx::Error> {
    let rows = sqlx::query!(
        "
        SELECT
              s.station_id AS \"station_id!\"
            , s.name
            , s.lat       AS \"lat!: f64\"
            , s.lon       AS \"lon!: f64\"
            , s.capacity
            , st.num_bikes_available
            , st.num_docks_available
            , st.is_renting
            , st.is_returning
        FROM gbfs_stations s
        LEFT JOIN gbfs_station_status st ON st.station_id = s.station_id
        WHERE st.is_installed OR st.is_installed IS NULL
        "
    )
    .fetch_all(&Database::pool())
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| GbfsStation {
            station_id: r.station_id,
            name: r.name,
            lat: r.lat,
            lon: r.lon,
            num_bikes_available: r.num_bikes_available,
            num_docks_available: r.num_docks_available,
            is_renting: r.is_renting.unwrap_or(false),
            is_returning: r.is_returning.unwrap_or(false),
            capacity: r.capacity,
        })
        .collect())
}

pub static SIMPLE_STOPS: LazyLock<RwLock<Vec<MapStop>>> = LazyLock::new(|| RwLock::new(Vec::new()));

static LAST_GBFS_HASH: AtomicU64 = AtomicU64::new(0);
static LAST_SIMPLE_STOPS_HASH: AtomicU64 = AtomicU64::new(0);
static LAST_ACTIVE_STOPS_HASH: AtomicU64 = AtomicU64::new(0);

const STOP_BROADCAST_INTERVAL_MS: i64 = 30_000;
static LAST_SIMPLE_STOPS_BROADCAST_MS: AtomicI64 = AtomicI64::new(0);
static LAST_ACTIVE_STOPS_BROADCAST_MS: AtomicI64 = AtomicI64::new(0);

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

struct ActiveStopsCache {
    trip_keys: HashSet<String>,
    schedule_generation: u64,
    ids: Vec<String>,
    simple: Vec<MapStop>,
    /// `None` when the last load failed, so that the next rebuild tries again.
    bearings: Option<Arc<HashMap<String, Bearing>>>,
}

#[allow(clippy::too_many_lines)]
async fn process_feed(
    app_state: Arc<V1AppState>,
    feed: Arc<FeedMessage>,
    active_stops_cache: &mut Option<ActiveStopsCache>,
    vehicle_tracker: &mut VehicleTracker,
) {
    let active_stops_feed = feed.clone();
    let active_stops_app_state = app_state.clone();
    let active_stops_task = async {
        let active_stops = {
            let start = Instant::now();
            let current_feed_trip_ids = active_stops_feed
                .entity
                .iter()
                .filter_map(|x| x.vehicle.as_ref())
                .filter_map(|x| x.trip.as_ref())
                .map(|x| x.trip_id().to_string())
                .collect::<HashSet<_>>();

            trace!(current_feed_trips = ?current_feed_trip_ids.len(), "Updating active trips");
            let stmts_start = Instant::now();

            {
                let tx = Database::pool().begin().await;
                let mut tx = match tx {
                    Ok(tx) => tx,
                    Err(e) => {
                        error!(?e, "Failed to begin transaction for active trips");
                        return;
                    }
                };

                if let Err(e) = Database::logged(
                    "delete_live_trips",
                    sqlx::query!("DELETE FROM live_trips").execute(&mut *tx),
                )
                .await
                {
                    error!(?e, "Failed to delete live trips");
                    return;
                }

                let trip_ids = current_feed_trip_ids.iter().cloned().collect::<Vec<_>>();
                let trip_keys = trip_ids.iter().map(|id| trip_key(id)).collect::<Vec<_>>();
                if let Err(e) = sqlx::query!(
                    "INSERT INTO live_trips (trip_id, trip_key)
                     SELECT * FROM UNNEST($1::text[], $2::text[])",
                    &trip_ids,
                    &trip_keys,
                )
                .execute(&mut *tx)
                .await
                {
                    error!(?e, "Failed to insert live trips");
                    return;
                }

                if let Err(e) = tx.commit().await {
                    error!(?e, "Failed to commit live trips");
                    return;
                }
            }

            let trip_keys = current_feed_trip_ids
                .iter()
                .map(|id| trip_key(id))
                .collect::<HashSet<_>>();
            let schedule_generation = crate::proto::gtfs_schedule::data::generation();
            let unchanged = active_stops_cache.as_ref().is_some_and(|cache| {
                cache.trip_keys == trip_keys && cache.schedule_generation == schedule_generation
            });
            if !unchanged {
                let stops = Database::logged(
                    "active_stops",
                    sqlx::query!(
                        "SELECT ids.stop_id AS \"stop_id!\", s.stop_name, s.longitude, s.latitude,
                                s.parent_station
                         FROM (
                             SELECT DISTINCT st.stop_id
                             FROM live_trips lt
                             JOIN gtfs_stop_times st ON st.trip_key = lt.trip_key
                         ) ids
                         LEFT JOIN gtfs_stops s ON s.stop_id = ids.stop_id
                         ORDER BY ids.stop_id"
                    )
                    .fetch_all(&Database::pool()),
                )
                .await;
                let stops = match stops {
                    Ok(stops) => stops,
                    Err(e) => {
                        error!(?e, "Failed to query active stops");
                        return;
                    }
                };
                let bearings = match active_stops_cache.as_ref() {
                    Some(cache) if cache.schedule_generation == schedule_generation => {
                        cache.bearings.clone()
                    }
                    _ => match load_stop_bearings().await {
                        Ok(bearings) => Some(Arc::new(bearings)),
                        Err(e) => {
                            error!(?e, "Failed to load stop bearings");
                            None
                        }
                    },
                };
                let ids = stops.iter().map(|stop| stop.stop_id.clone()).collect();
                let simple = stops
                    .into_iter()
                    .filter_map(|stop| {
                        let bearing = bearings
                            .as_ref()
                            .and_then(|bearings| bearings.get(&stop.stop_id))
                            .map(|bearing| bearing.degrees());
                        let parent_station =
                            stop.parent_station.filter(|parent| !parent.is_empty());
                        Some(MapStop {
                            id: stop.stop_id,
                            name: stop.stop_name?,
                            latitude: to_f32(stop.latitude?),
                            longitude: to_f32(stop.longitude?),
                            parent_station,
                            bearing,
                        })
                    })
                    .collect();
                *active_stops_cache = Some(ActiveStopsCache {
                    trip_keys,
                    schedule_generation,
                    ids,
                    simple,
                    bearings,
                });
            }
            let Some(cache) = active_stops_cache.as_ref() else {
                return;
            };
            SIMPLE_STOPS.write().await.clone_from(&cache.simple);
            broadcast_simple_stops(&active_stops_app_state, cache.simple.clone()).await;
            trace!(took = ?stmts_start.elapsed(), total = ?start.elapsed(), "Updated active trips");
            cache.ids.clone()
        };

        broadcast_active_stops(&active_stops_app_state, active_stops).await;
    };

    let vehicles_feed = feed;
    let vehicles_app_state = app_state;
    let vehicles_task = async {
        let previous_positions = {
            let rows = Database::logged(
                "previous_positions",
                sqlx::query!(
                    "
                    SELECT
                          vehicle_id
                        , latitude
                        , longitude
                        , bearing
                    FROM live_vehicles
                    ",
                )
                .fetch_all(&Database::pool()),
            )
            .await;

            match rows {
                Ok(rows) => rows
                    .into_iter()
                    .map(|r| {
                        let previous = PreviousPosition {
                            position: LatLng {
                                lat: r.latitude,
                                lng: r.longitude,
                            },
                            bearing: r.bearing.map(|b| Bearing::from_degrees(b).degrees()),
                        };
                        (r.vehicle_id, previous)
                    })
                    .collect(),
                Err(e) => {
                    error!(?e, "Error fetching previous positions");
                    HashMap::new()
                }
            }
        };

        let trip_keys = vehicles_feed
            .entity
            .iter()
            .filter_map(|x| x.vehicle.as_ref()?.trip.as_ref())
            .map(|trip| trip_key(trip.trip_id()))
            .collect::<HashSet<_>>();
        if let Err(e) = vehicle_tracker
            .update_paths(&trip_keys, crate::proto::gtfs_schedule::data::generation())
            .await
        {
            error!(?e, "Failed to load trip paths");
        }

        let schedule_offsets = crate::database::schedule_offsets::snapshot();
        let LiveVehicles {
            vehicles,
            stop_times: all_stop_times,
            base_midnight: best_base,
            progress,
        } = live_vehicles::build(
            &vehicles_feed,
            vehicle_tracker,
            &FeedContext {
                previous_positions: &previous_positions,
                offsets: &schedule_offsets,
                now: jiff::Timestamp::now().as_second(),
            },
        );

        trace!(current_vehicles = ?vehicles.len(), "Updating vehicles");

        let metadata = crate::database::schedule_metadata::snapshot();

        let vehicles = vehicles
            .into_iter()
            .map(|mut v| {
                v.route_long_name = metadata.route_name(&v.route_id).map(str::to_owned);
                v.trip_headsign = metadata
                    .headsign(&v.trip_id, &trip_key(&v.trip_id))
                    .map(str::to_owned);
                v
            })
            .collect::<Vec<_>>();

        let stmts_start = Instant::now();

        {
            let mut tx = match Database::pool().begin().await {
                Ok(tx) => tx,
                Err(e) => {
                    error!(?e, "Failed to begin transaction for vehicles");
                    return;
                }
            };

            if let Err(e) = Database::logged(
                "delete_live_vehicles",
                sqlx::query!("DELETE FROM live_vehicles").execute(&mut *tx),
            )
            .await
            {
                error!(?e, "Failed to delete live vehicles");
                return;
            }

            if let Err(e) = Database::logged(
                "delete_live_trip_stop_times",
                sqlx::query!("DELETE FROM live_trip_stop_times").execute(&mut *tx),
            )
            .await
            {
                error!(?e, "Failed to delete live trip stop times");
                return;
            }

            if let Err(e) = snapshot::insert_vehicles(&mut tx, &vehicles).await {
                error!(?e, "Failed to insert live vehicles");
                return;
            }
            if let Err(e) = snapshot::insert_stop_times(&mut tx, &all_stop_times).await {
                error!(?e, "Failed to insert live trip stop times");
                return;
            }

            if let Err(e) = Database::logged(
                "update_base_midnight",
                sqlx::query!(
                    "UPDATE live_feed_metadata SET base_midnight = $1 WHERE id = 0",
                    best_base
                )
                .execute(&mut *tx),
            )
            .await
            {
                error!(?e, "Failed to update base midnight");
                return;
            }

            if let Err(e) = tx.commit().await {
                error!(?e, "Failed to commit vehicles transaction");
                return;
            }
        }

        vehicle_tracker.progress = progress;
        trace!(took = ?stmts_start.elapsed(), "Updated vehicles");

        let frame =
            tokio::task::spawn_blocking(move || Broadcast::Vehicles(vehicles).into_frame()).await;

        let frame = match frame {
            Ok(Ok(frame)) => frame,
            Ok(Err(e)) => {
                error!(?e, "Error serializing vehicles");
                return;
            }
            Err(e) => {
                error!(?e, "Error joining thread");
                return;
            }
        };

        INITIAL_STATE.update_vehicles(frame.clone()).await;

        vehicles_app_state.send_transmission(Transmission::BroadcastToAll(frame));
    };
    tokio::join!(active_stops_task, vehicles_task);
}

/// Depth of the outbound transmission ring. Broadcasts are recoverable from
/// `INITIAL_STATE` and per-account notices from the database, so this only sets
/// how much slack a connection has before it has to resend them.
const TRANSMISSION_CAPACITY: usize = 256;

pub struct V1AppState {
    tx: broadcast::Sender<Arc<Transmission>>,
    flag_changes: watch::Sender<()>,
}
impl V1AppState {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(TRANSMISSION_CAPACITY);
        let (flag_changes, _) = watch::channel(());

        Self { tx, flag_changes }
    }

    pub fn send_transmission(&self, transmission: Transmission) {
        match &transmission {
            Transmission::BroadcastToAll(_) => trace!("Sending broadcast"),
            Transmission::UserNotice { user_id, .. } => {
                trace!(%user_id, "Sending per-account notice");
            }
        }

        let _ = self.tx.send(Arc::new(transmission));
    }

    pub fn get_transmission_receiver(&self) -> broadcast::Receiver<Arc<Transmission>> {
        self.tx.subscribe()
    }
}

pub enum Transmission {
    BroadcastToAll(Frame),
    /// Per-account notice(s) for `user_id` (broadcast to all connection tasks,
    /// each filters by its own user). `frame` is a `Broadcast::UserNotices`.
    UserNotice {
        user_id: String,
        frame: Frame,
    },
}

/// Push a per-account notice update to a single account's connections.
pub fn send_user_notice(user_id: &str, notices: &[GlobalNotice]) {
    let Ok(frame) = Broadcast::UserNotices(notices.to_vec()).into_frame() else {
        return;
    };
    if let Some(state) = V1_APP_STATE.get() {
        state.send_transmission(Transmission::UserNotice {
            user_id: user_id.to_string(),
            frame,
        });
    }
}

/// Notify a specific session's WS connection that it was force-expired/revoked.
/// Only the connection whose `session_id` matches receives the message.
pub fn notify_session_revoked(user_id: &str, session_id: &str) {
    admin_notifications::ADMIN_NOTIFICATION_TX
        .send(std::sync::Arc::new(
            admin_notifications::AdminNotification::SessionRevoked {
                user_id: user_id.to_string(),
                session_id: session_id.to_string(),
            },
        ))
        .ok();
}
