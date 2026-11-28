export type Position = [number, number];

/**
 * A move of one vehicle along `points`, from `from` to `to`, at constant speed.
 * Times use `performance.now()`.
 */
export type Track = {
  from: Position;
  to: Position;
  /** All points of the move, from `from` to `to`. */
  points: Position[];
  /** Distance from `from` to each point of `points`, in degrees of latitude. */
  distances: number[];
  start: number;
  duration: number;
};

function distance(a: Position, b: Position): number {
  const lngScale = Math.cos((a[1] * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * lngScale, b[1] - a[1]);
}

export function makeTrack(points: Position[], start: number, duration: number): Track {
  const distances = [0];
  for (let i = 1; i < points.length; i++) {
    distances.push(distances[i - 1]! + distance(points[i - 1]!, points[i]!));
  }
  return {
    from: points[0]!,
    to: points[points.length - 1]!,
    points,
    distances,
    start,
    duration,
  };
}

export function isMoving(track: Track, now: number): boolean {
  return now - track.start < track.duration;
}

/** Distance along the track at `now`, in the units of `track.distances`. */
export function distanceAt(track: Track, now: number): number {
  const total = track.distances[track.distances.length - 1]!;
  if (!isMoving(track, now)) return total;
  return (total * (now - track.start)) / track.duration;
}

export function positionAt(track: Track, now: number): Position {
  if (!isMoving(track, now)) return track.to;
  const along = distanceAt(track, now);
  const { points, distances } = track;
  let i = 1;
  while (i < points.length - 1 && distances[i]! < along) i++;
  const from = points[i - 1]!;
  const to = points[i]!;
  const length = distances[i]! - distances[i - 1]!;
  const t = length > 0 ? (along - distances[i - 1]!) / length : 1;
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
}
