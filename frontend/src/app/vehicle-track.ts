export type Position = [number, number];

/** How the speed of a move changes at its start and end. */
export type TrackEasing = {
  /** Speed at the start, in the units of `Track.distances` per ms. */
  startSpeed: number;
  /** In the first `accel` ms, the speed changes at a constant rate from `startSpeed` to the cruise speed. */
  accel: number;
  /** The vehicle slows down at a constant rate and stops at `to` in the last `brake` ms. */
  brake: number;
};

const NO_EASING: TrackEasing = { startSpeed: 0, accel: 0, brake: 0 };

/**
 * A move of one vehicle along `points`, from `from` to `to`. Between the
 * phases of `TrackEasing`, the vehicle moves at the constant `speed`. Times use
 * `performance.now()`.
 */
export type Track = {
  from: Position;
  to: Position;
  /** All points of the move, from `from` to `to`. */
  points: Position[];
  /** Distance from `from` to each point of `points`, in degrees of latitude. */
  distances: number[];
  start: number;
  /** Total time of the move, including `brake`. */
  duration: number;
  /** Cruise speed, in the units of `distances` per ms. */
  speed: number;
} & TrackEasing;

/**
 * Shortest segment that gives a direction: 2 m, in degrees of latitude. The positions
 * have an error of about 0.2 m, so a shorter segment can point the wrong way.
 */
const MIN_HEADING_DISTANCE = 1.8e-5;

/** Distance between two positions, in degrees of latitude. */
export function distance(a: Position, b: Position): number {
  const lngScale = Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * lngScale, b[1] - a[1]);
}

/**
 * Makes a track that moves for `cruise` ms, then stops in `easing.brake` ms.
 * `easing.accel` is a part of `cruise`.
 */
export function makeTrack(
  points: Position[],
  start: number,
  cruise: number,
  easing: TrackEasing = NO_EASING,
): Track {
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1]! + distance(points[i - 1]!, points[i]!));
  }
  const total = distances[distances.length - 1]!;
  const { accel, brake } = easing;
  // A high start speed on a short move would need a negative cruise speed.
  // The start speed is limited so that the acceleration phase alone covers the move.
  const startSpeed = accel > 0 ? Math.min(easing.startSpeed, (2 * total) / accel) : 0;
  // The acceleration phase covers `startSpeed * accel / 2` plus half the
  // cruise distance for the same time. The brake phase covers half.
  const time = cruise - accel / 2 + brake / 2;
  const speed = time > 0 ? Math.max(0, (total - (startSpeed * accel) / 2) / time) : 0;
  return {
    from: points[0]!,
    to: points[points.length - 1]!,
    points,
    distances,
    start,
    duration: cruise + brake,
    speed,
    startSpeed,
    accel,
    brake,
  };
}

export function isMoving(track: Track, now: number): boolean {
  return now - track.start < track.duration;
}

/** Speed at `now`, in the units of `track.distances` per ms. */
export function speedAt(track: Track, now: number): number {
  if (!isMoving(track, now)) return 0;
  const { speed, startSpeed, accel, brake } = track;
  const elapsed = now - track.start;
  const brakeStart = track.duration - brake;
  if (elapsed < accel) return startSpeed + ((speed - startSpeed) * elapsed) / accel;
  if (elapsed <= brakeStart) return speed;
  return speed * (1 - (elapsed - brakeStart) / brake);
}

/** Distance along the track at `now`, in the units of `track.distances`. */
export function distanceAt(track: Track, now: number): number {
  const total = track.distances[track.distances.length - 1]!;
  if (!isMoving(track, now)) return total;
  const { speed, startSpeed, accel, brake } = track;
  const elapsed = now - track.start;
  const brakeStart = track.duration - brake;
  if (elapsed < accel) {
    return startSpeed * elapsed + ((speed - startSpeed) * elapsed * elapsed) / (2 * accel);
  }
  const accelled = ((startSpeed + speed) * accel) / 2;
  if (elapsed <= brakeStart) return accelled + speed * (elapsed - accel);
  const braking = elapsed - brakeStart;
  const cruised = accelled + speed * (brakeStart - accel);
  return Math.min(total, cruised + speed * (braking - (braking * braking) / (2 * brake)));
}

/** Index of the end point of the segment that contains distance `along`. */
function segmentEnd(track: Track, along: number): number {
  const { points, distances } = track;
  let i = 1;
  while (i < points.length - 1 && distances[i]! < along) i++;
  return i;
}

export function positionAt(track: Track, now: number): Position {
  if (!isMoving(track, now)) return track.to;
  const along = distanceAt(track, now);
  const { points, distances } = track;
  const i = segmentEnd(track, along);
  const from = points[i - 1]!;
  const to = points[i]!;
  const length = distances[i]! - distances[i - 1]!;
  const t = length > 0 ? (along - distances[i - 1]!) / length : 1;
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
}

/**
 * Direction of travel at `now`, in degrees clockwise from north. After the move ends,
 * it is the direction of the last segment. A segment that is too short uses the direction
 * of the nearest earlier segment, or else of the nearest later one. Returns null if all
 * segments are too short.
 */
export function headingAt(track: Track, now: number): number | null {
  const { points, distances } = track;
  const current = segmentEnd(track, distanceAt(track, now));
  const isLongEnough = (i: number) => distances[i]! - distances[i - 1]! >= MIN_HEADING_DISTANCE;
  let i = current;
  while (i > 0 && !isLongEnough(i)) i--;
  if (i === 0) {
    i = current + 1;
    while (i < points.length && !isLongEnough(i)) i++;
    if (i >= points.length) return null;
  }
  const [fromLng, fromLat] = points[i - 1]!;
  const [toLng, toLat] = points[i]!;
  const east = (toLng - fromLng) * Math.cos((fromLat * Math.PI) / 180);
  const degrees = (Math.atan2(east, toLat - fromLat) * 180) / Math.PI;
  return degrees < 0 ? degrees + 360 : degrees;
}
