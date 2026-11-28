/**
 * Time constant of the heading easing, in ms. A turn reaches about 90% of its angle
 * after 2.3 time constants, so a bend takes about 150 ms.
 */
const HEADING_TIME_CONSTANT_MS = 65;

/** An eased heading closer than this to its target, in degrees, counts as settled. */
export const SETTLED_DEGREES = 0.5;

function normalize(degrees: number): number {
  const d = degrees % 360;
  return d < 0 ? d + 360 : d;
}

/** Signed difference from `from` to `to` along the shorter turn, in (-180, 180]. */
export function turnBetween(from: number, to: number): number {
  const d = normalize(to - from);
  return d > 180 ? d - 360 : d;
}

/**
 * Moves heading `from` toward `to` by the share of the turn that `elapsedMs` allows.
 * Both are in degrees clockwise from north. The turn takes the shorter way.
 */
export function easeHeading(from: number, to: number, elapsedMs: number): number {
  if (elapsedMs <= 0) return from;
  const share = 1 - Math.exp(-elapsedMs / HEADING_TIME_CONSTANT_MS);
  return normalize(from + turnBetween(from, to) * share);
}

/**
 * Angle on the screen of the ground heading `heading`, in degrees clockwise from up.
 * The map bearing turns the ground. The pitch shortens the part along the view
 * direction. This ignores perspective, so the angle is approximate on a pitched map.
 */
export function screenHeading(heading: number, mapBearing: number, pitch: number): number {
  const turned = ((heading - mapBearing) * Math.PI) / 180;
  const across = Math.sin(turned);
  const along = Math.cos(turned) * Math.cos((pitch * Math.PI) / 180);
  return normalize((Math.atan2(across, along) * 180) / Math.PI);
}
