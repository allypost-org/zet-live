use std::{collections::BTreeMap, fmt, net::IpAddr, time::Duration};

use serde::{Deserialize, Serialize};
use tokio::{sync::watch, time::Instant};

use super::WorkerName;
use crate::http_client::MAX_RETRY_AFTER;

const JOB_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub(super) struct WorkerId(u64);

impl fmt::Display for WorkerId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(super) struct JobId(u64);

impl JobId {
    pub const BYTES: usize = size_of::<u64>();

    pub const fn from_be_bytes(bytes: [u8; Self::BYTES]) -> Self {
        Self(u64::from_be_bytes(bytes))
    }

    pub const fn to_be_bytes(self) -> [u8; Self::BYTES] {
        self.0.to_be_bytes()
    }
}

impl fmt::Display for JobId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Settings {
    pub url: url::Url,
    pub paused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Job {
    pub id: JobId,
    pub url: url::Url,
    pub interval: Duration,
}

enum Slot {
    Idle(Idle),
    Pending(Pending),
}

#[derive(Clone, Copy)]
struct Idle {
    last_start: Option<Instant>,
}

impl Idle {
    fn start(self, id: JobId, started: Instant, forced: bool) -> Pending {
        debug_assert!(self.last_start.is_none_or(|last| last <= started));
        Pending {
            id,
            started,
            forced,
        }
    }
}

#[derive(Clone, Copy)]
struct Pending {
    id: JobId,
    started: Instant,
    forced: bool,
}

impl Pending {
    fn deadline(&self) -> Instant {
        self.started + JOB_TIMEOUT
    }

    const fn idle(self) -> Idle {
        Idle {
            last_start: Some(self.started),
        }
    }

    fn complete(self, id: JobId, now: Instant) -> Option<(Idle, Completion)> {
        if self.id != id || now >= self.deadline() {
            return None;
        }
        Some((
            self.idle(),
            Completion {
                elapsed: now - self.started,
                forced: self.forced,
            },
        ))
    }
}

pub(super) struct Completion {
    pub elapsed: Duration,
    pub forced: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(super) enum WorkerSource {
    Local,
    Remote { address: IpAddr },
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum WorkerStatus {
    InProgress,
    Paused,
    BackingOff,
    Idle,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSummary {
    id: WorkerId,
    name: Option<WorkerName>,
    #[serde(flatten)]
    source: WorkerSource,
    status: WorkerStatus,
    next_fetch_at: Option<jiff::Timestamp>,
}

struct Worker {
    source: WorkerSource,
    name: Option<WorkerName>,
    assignments: watch::Sender<Option<Job>>,
    blocked_until: Option<Instant>,
    slot: Slot,
}

impl Worker {
    const fn last_start(&self) -> Option<Instant> {
        match self.slot {
            Slot::Idle(idle) => idle.last_start,
            Slot::Pending(job) => Some(job.started),
        }
    }

    /// Earliest time at which this worker may fetch again. `None` means now.
    fn ready_at(&self, interval: Duration) -> Option<Instant> {
        self.last_start()
            .map(|last| last + interval)
            .max(self.blocked_until)
    }

    fn is_blocked(&self, now: Instant) -> bool {
        self.blocked_until.is_some_and(|until| until > now)
    }

    fn cancel(&mut self, pending: Pending) {
        self.slot = Slot::Idle(pending.idle());
        self.assignments.send_replace(None);
    }
}

/// Assigns fetch slots to workers in a rotation.
///
/// Each worker fetches at most once per `interval` and keeps its own
/// `Retry-After` block, because upstream rate limits usually apply per IP.
/// Slots are spaced `interval / n` apart, where `n` is the number of
/// workers that are not blocked. When a worker is blocked, the other workers
/// close the gap.
pub(super) struct Scheduler {
    interval: Duration,
    settings: Settings,
    workers: BTreeMap<WorkerId, Worker>,
    next_worker: u64,
    next_job: u64,
    last_slot: Option<Instant>,
    forced: bool,
}

impl Scheduler {
    pub const fn new(interval: Duration, settings: Settings) -> Self {
        Self {
            interval,
            settings,
            workers: BTreeMap::new(),
            next_worker: 1,
            next_job: 1,
            last_slot: None,
            forced: false,
        }
    }

    pub fn register(
        &mut self,
        source: WorkerSource,
        name: Option<WorkerName>,
    ) -> (WorkerId, watch::Receiver<Option<Job>>) {
        let id = WorkerId(self.next_worker);
        self.next_worker += 1;
        let (assignments, receiver) = watch::channel(None);
        self.workers.insert(
            id,
            Worker {
                source,
                name,
                assignments,
                blocked_until: None,
                slot: Slot::Idle(Idle { last_start: None }),
            },
        );
        (id, receiver)
    }

    pub fn worker_list(&self) -> Vec<WorkerSummary> {
        let now = Instant::now();
        let wall = jiff::Timestamp::now();
        let next_fetches = self.next_fetches(now);
        self.workers
            .iter()
            .map(|(&id, worker)| WorkerSummary {
                id,
                name: worker.name.clone(),
                source: worker.source,
                status: if matches!(worker.slot, Slot::Pending(_)) {
                    WorkerStatus::InProgress
                } else if self.settings.paused {
                    WorkerStatus::Paused
                } else if worker.is_blocked(now) {
                    WorkerStatus::BackingOff
                } else {
                    WorkerStatus::Idle
                },
                next_fetch_at: next_fetches
                    .get(&id)
                    .and_then(|next| wall.checked_add(next.duration_since(now)).ok()),
            })
            .collect()
    }

    pub fn unregister(&mut self, id: WorkerId) -> bool {
        self.workers
            .remove(&id)
            .is_some_and(|worker| matches!(worker.slot, Slot::Pending(_)))
    }

    pub fn update_settings(&mut self, settings: Settings) -> bool {
        let changed = settings != self.settings;
        if self.settings.url != settings.url || (settings.paused && !self.settings.paused) {
            self.cancel_pending();
            self.forced = false;
        }
        if self.settings.url.origin() != settings.url.origin() {
            for worker in self.workers.values_mut() {
                worker.blocked_until = None;
            }
        }
        self.settings = settings;
        changed
    }

    pub const fn force(&mut self) {
        self.forced = true;
    }

    pub fn back_off(&mut self, id: WorkerId, now: Instant, delay: Duration) {
        let Some(worker) = self.workers.get_mut(&id) else {
            return;
        };
        if !delay.is_zero() {
            worker.blocked_until = worker
                .blocked_until
                .max(Some(now + delay.min(MAX_RETRY_AFTER)));
        }
    }

    fn cancel_pending(&mut self) {
        for worker in self.workers.values_mut() {
            if let Slot::Pending(pending) = worker.slot {
                worker.cancel(pending);
            }
        }
    }

    fn spacing(&self, now: Instant) -> Duration {
        let unblocked = self
            .workers
            .values()
            .filter(|worker| !worker.is_blocked(now))
            .count()
            .max(1);
        self.interval / u32::try_from(unblocked).unwrap_or(u32::MAX)
    }

    fn candidate(&self, now: Instant) -> Option<(WorkerId, Instant)> {
        if self.settings.paused && !self.forced {
            return None;
        }

        let (&id, worker) = self
            .workers
            .iter()
            .filter(|(_, worker)| matches!(worker.slot, Slot::Idle(_)))
            .min_by_key(|(_, worker)| (worker.ready_at(self.interval), worker.last_start()))?;
        let previous = self.last_slot.filter(|_| !self.forced);
        Some((
            id,
            slot_due(
                now,
                worker.ready_at(self.interval),
                previous,
                self.spacing(now),
            ),
        ))
    }

    fn next_fetches(&self, now: Instant) -> BTreeMap<WorkerId, Instant> {
        let mut estimates = BTreeMap::new();
        let mut previous = if self.forced
            && let Some((id, due)) = self.candidate(now)
        {
            let due = due.max(now);
            estimates.insert(id, due);
            Some(due)
        } else {
            self.last_slot
        };
        if self.settings.paused {
            return estimates;
        }

        // Requests in progress can change the rotation if they finish late.
        let spacing = self.spacing(now);
        let mut queue = self
            .workers
            .iter()
            .filter(|(id, _)| !estimates.contains_key(*id))
            .map(|(&id, worker)| (worker.ready_at(self.interval), worker.last_start(), id))
            .collect::<Vec<_>>();
        queue.sort_unstable();
        for (ready, _, id) in queue {
            let due = slot_due(now, ready, previous, spacing).max(now);
            previous = Some(due);
            estimates.insert(id, due);
        }
        estimates
    }

    pub fn next_wake(&self, now: Instant) -> Option<Instant> {
        let timeouts = self
            .workers
            .values()
            .filter_map(|worker| match worker.slot {
                Slot::Idle(_) => None,
                Slot::Pending(job) => Some(job.deadline()),
            });
        // The slot spacing shrinks when a block ends.
        let unblocks = self
            .workers
            .values()
            .filter_map(|worker| worker.blocked_until)
            .filter(|until| *until > now);
        timeouts
            .chain(unblocks)
            .chain(self.candidate(now).map(|(_, slot)| slot))
            .min()
    }

    pub fn expire(&mut self, now: Instant) -> bool {
        let mut expired = false;
        for worker in self.workers.values_mut() {
            if let Slot::Pending(pending) = worker.slot
                && now >= pending.deadline()
            {
                worker.cancel(pending);
                expired = true;
            }
        }
        expired
    }

    pub fn poll(&mut self, now: Instant) -> Option<WorkerId> {
        let (id, due) = self.candidate(now)?;
        if now < due {
            return None;
        }

        let worker = self.workers.get_mut(&id).expect("candidate is registered");
        let Slot::Idle(idle) = worker.slot else {
            unreachable!("candidate has an idle slot");
        };
        let job = Job {
            id: JobId(self.next_job),
            url: self.settings.url.clone(),
            interval: self.interval,
        };
        self.next_job += 1;
        let forced = std::mem::take(&mut self.forced);
        self.last_slot = Some(now);
        worker.slot = Slot::Pending(idle.start(job.id, now, forced));
        worker.assignments.send_replace(Some(job));
        Some(id)
    }

    pub fn complete(&mut self, worker: WorkerId, job: JobId, now: Instant) -> Option<Completion> {
        let worker = self.workers.get_mut(&worker)?;
        let Slot::Pending(pending) = worker.slot else {
            return None;
        };
        let (idle, completion) = pending.complete(job, now)?;
        worker.slot = Slot::Idle(idle);
        Some(completion)
    }
}

fn slot_due(
    now: Instant,
    ready: Option<Instant>,
    previous: Option<Instant>,
    spacing: Duration,
) -> Instant {
    let ready = ready.unwrap_or(now);
    let spaced = previous.map_or(now, |last| last + spacing);
    ready.max(spaced)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::time::Instant;

    use super::{JobId, Scheduler, Settings, WorkerId, WorkerSource};

    fn settings(paused: bool) -> Settings {
        Settings {
            url: "http://localhost/feed".parse().expect("feed URL"),
            paused,
        }
    }

    fn assigned(scheduler: &mut Scheduler, now: Instant) -> Option<(WorkerId, JobId)> {
        let worker = scheduler.poll(now)?;
        let super::Slot::Pending(job) = scheduler.workers[&worker].slot else {
            panic!("expected assigned job");
        };
        Some((worker, job.id))
    }

    fn run(scheduler: &mut Scheduler, now: Instant) -> Option<WorkerId> {
        let (worker, job) = assigned(scheduler, now)?;
        assert!(scheduler.complete(worker, job, now).is_some());
        Some(worker)
    }

    #[test]
    fn forecasts_each_workers_next_slot_in_rotation() {
        let start = Instant::now();
        let interval = Duration::from_secs(12);
        let slot = interval / 3;
        let mut scheduler = Scheduler::new(interval, settings(false));
        let (a, _) = scheduler.register(WorkerSource::Local, None);
        let (b, _) = scheduler.register(WorkerSource::Local, None);
        let (c, _) = scheduler.register(WorkerSource::Local, None);

        assert_eq!(scheduler.poll(start), Some(a));
        assert_eq!(
            scheduler.next_fetches(start),
            [
                (a, start + interval),
                (b, start + slot),
                (c, start + slot * 2)
            ]
            .into()
        );

        scheduler.back_off(b, start, interval * 2);
        let slot = interval / 2;
        assert_eq!(
            scheduler.next_fetches(start),
            [
                (a, start + interval),
                (b, start + interval * 2),
                (c, start + slot)
            ]
            .into()
        );
    }

    #[test]
    fn forecasts_only_the_queued_force_sync_while_paused() {
        let start = Instant::now();
        let mut scheduler = Scheduler::new(Duration::from_secs(10), settings(true));
        let (first, _) = scheduler.register(WorkerSource::Local, None);
        scheduler.register(WorkerSource::Local, None);

        assert!(scheduler.next_fetches(start).is_empty());
        scheduler.force();
        assert_eq!(scheduler.next_fetches(start), [(first, start)].into());
    }

    #[test]
    fn three_workers_poll_evenly_and_two_keep_polling_after_disconnect() {
        let start = Instant::now();
        let interval = Duration::from_secs(10);
        let slot = interval / 3;
        let mut scheduler = Scheduler::new(interval, settings(false));
        let (a, _) = scheduler.register(WorkerSource::Local, None);
        let (b, _) = scheduler.register(WorkerSource::Local, None);
        let (c, _) = scheduler.register(WorkerSource::Local, None);

        assert_eq!(run(&mut scheduler, start), Some(a));
        assert_eq!(
            scheduler.poll(start + slot - Duration::from_millis(1)),
            None
        );
        assert_eq!(run(&mut scheduler, start + slot), Some(b));
        assert_eq!(run(&mut scheduler, start + slot * 2), Some(c));
        assert_eq!(scheduler.poll(start + slot * 3), None);
        assert_eq!(run(&mut scheduler, start + interval), Some(a));

        scheduler.unregister(c);
        assert_eq!(
            run(&mut scheduler, start + Duration::from_secs(15)),
            Some(b)
        );
        assert_eq!(scheduler.poll(start + Duration::from_secs(20)), Some(a));
    }

    #[test]
    fn missed_slots_do_not_cause_catch_up_requests() {
        let start = Instant::now();
        let interval = Duration::from_secs(10);
        let mut scheduler = Scheduler::new(interval, settings(false));
        let (a, _) = scheduler.register(WorkerSource::Local, None);
        let (b, _) = scheduler.register(WorkerSource::Local, None);
        let (c, _) = scheduler.register(WorkerSource::Local, None);
        let slot = interval / 3;

        for (index, worker) in [a, b, c].into_iter().enumerate() {
            let index = u32::try_from(index).expect("worker index");
            let now = start + slot * index;
            let (assigned_worker, job) = assigned(&mut scheduler, now).expect("slot is due");
            assert_eq!(assigned_worker, worker);
            assert!(scheduler.complete(worker, job, now).is_some());
        }

        let now = start + interval * 2;
        assert_eq!(scheduler.poll(now), Some(a));
        assert_eq!(scheduler.poll(now), None);
        assert_eq!(scheduler.poll(now + slot), Some(b));
    }

    #[test]
    fn other_workers_keep_pace_while_one_worker_backs_off() {
        let start = Instant::now();
        let at = |secs| start + Duration::from_secs(secs);
        let mut scheduler = Scheduler::new(Duration::from_secs(12), settings(false));
        let (a, _) = scheduler.register(WorkerSource::Local, None);
        let (b, _) = scheduler.register(WorkerSource::Local, None);
        let (c, c_assignments) = scheduler.register(WorkerSource::Local, None);

        assert_eq!(run(&mut scheduler, at(0)), Some(a));
        let (_, b_job) = assigned(&mut scheduler, at(4)).expect("slot for b");
        let (_, c_job) = assigned(&mut scheduler, at(8)).expect("slot for c");

        // B reports a rate limit. Only B is blocked; C keeps its assignment.
        assert!(scheduler.complete(b, b_job, at(8)).is_some());
        scheduler.back_off(b, at(8), Duration::from_secs(36));
        assert_eq!(
            c_assignments.borrow().as_ref().map(|job| job.id),
            Some(c_job)
        );
        assert!(scheduler.complete(c, c_job, at(8)).is_some());

        // A and C split the interval while B is blocked.
        assert_eq!(scheduler.poll(at(14) - Duration::from_millis(1)), None);
        for (secs, worker) in [(14, a), (20, c), (26, a), (32, c), (38, a)] {
            assert_eq!(run(&mut scheduler, at(secs)), Some(worker));
        }

        // B returns when its block ends, and the slots shrink again.
        assert_eq!(scheduler.next_wake(at(38)), Some(at(44)));
        for (secs, worker) in [(44, b), (48, c), (52, a), (56, b)] {
            assert_eq!(run(&mut scheduler, at(secs)), Some(worker));
        }
    }

    #[test]
    fn pause_cancels_a_slot_and_force_allows_one_poll() {
        let start = Instant::now();
        let interval = Duration::from_secs(10);
        let mut scheduler = Scheduler::new(interval, settings(false));
        let (a, mut assignments) = scheduler.register(WorkerSource::Local, None);
        let (_, first) = assigned(&mut scheduler, start).expect("first slot");
        assignments.borrow_and_update();
        scheduler.update_settings(settings(true));
        assert!(assignments.has_changed().expect("worker is registered"));
        assert!(assignments.borrow().is_none());
        assert!(scheduler.complete(a, first, start).is_none());
        assert_eq!(scheduler.poll(start + interval), None);

        scheduler.force();
        assert_eq!(scheduler.poll(start + interval / 2), None);
        assert_eq!(scheduler.poll(start + interval), Some(a));
        let forced = assignments.borrow().as_ref().expect("force assignment").id;
        assert!(scheduler.complete(a, forced, start + interval).is_some());
        assert_eq!(scheduler.poll(start + interval * 2), None);

        scheduler.update_settings(settings(false));
        assert_eq!(scheduler.poll(start + interval * 2), Some(a));
    }

    #[test]
    fn expired_results_do_not_clear_the_next_assignment() {
        let start = Instant::now();
        let deadline = start + super::JOB_TIMEOUT;
        let mut scheduler = Scheduler::new(Duration::from_secs(10), settings(false));
        let (worker, mut assignments) = scheduler.register(WorkerSource::Local, None);
        assert_eq!(scheduler.poll(start), Some(worker));
        let first = assignments
            .borrow_and_update()
            .as_ref()
            .expect("first job")
            .id;

        assert!(scheduler.complete(worker, first, deadline).is_none());
        assert!(scheduler.expire(deadline));
        assert!(assignments.has_changed().expect("worker is registered"));
        assert!(assignments.borrow_and_update().is_none());
        assert!(!scheduler.expire(deadline));
        assert!(!assignments.has_changed().expect("worker is registered"));

        assert_eq!(scheduler.poll(deadline), Some(worker));
        let next = assignments
            .borrow_and_update()
            .as_ref()
            .expect("next job")
            .id;
        assert!(scheduler.complete(worker, first, deadline).is_none());
        assert!(scheduler.complete(worker, next, deadline).is_some());
        assert!(!assignments.has_changed().expect("worker is registered"));
    }
}
