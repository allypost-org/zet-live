import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { MapRef } from "react-map-gl/maplibre";
import type { GeoJSONSource, Map as MaplibreMap } from "maplibre-gl";
import type { Feature, FeatureCollection, Point } from "geojson";
import {
  appRequestAnimationFrame,
  cancelAnimationOrIdleCallback,
} from "@/utils/polyfill/requestSomeCallback";
import { useSetting, type VehicleMotion } from "@/settings";
import { DEFAULT_MOVE_INTERVAL_MS } from "@/app/vehicle-move-interval";
import {
  distanceAt,
  isMoving,
  makeTrack,
  positionAt,
  speedAt,
  type Position,
  type Track,
} from "@/app/vehicle-track";

/**
 * Below this zoom, vehicles move by only a few pixels, so the trail mode is
 * used. This also prevents expensive updates when most vehicles are visible.
 */
const MIN_ANIMATED_ZOOM = 13;

/** A move longer than this is a jump in the data, so the vehicle does not animate. */
const MAX_ANIMATED_MOVE_DEGREES = 0.02;

/**
 * Each `setData` makes MapLibre rebuild the vehicle tiles, which is expensive.
 * The source gets new data only when a visible vehicle moved at least this
 * many screen pixels since the last update.
 */
const MIN_STEP_PIXELS = 2;
/** Minimum time between two updates of the source. */
const MIN_UPDATE_INTERVAL_MS = 1000 / 30;

/**
 * A move continues for this time after the next position is expected, while
 * the vehicle slows down to a stop. The feed does not tell if a vehicle will
 * stop, for example at a stop or at a traffic light. If the next position
 * shows that the vehicle still moves, a new move starts before the vehicle
 * slows down. Otherwise, the vehicle stops smoothly.
 */
const MAX_BRAKE_MS = 1500;
/**
 * At the start of a move, the speed changes from the current speed of the
 * vehicle to the new speed during this time. This prevents sudden changes of
 * speed, also at a start from a stop. The vehicle still arrives when the next
 * position is expected.
 */
const MAX_ACCEL_MS = 1000;

/** How a vehicle moves to its new position. */
export type VehicleMove = {
  /** Expected time until the next position, in ms. */
  duration: number;
  /** The previous position that the server sent for the vehicle. */
  from: Position | null;
  /** Points of the route between `from` and the new position. */
  via: Position[];
};

export type VehicleFeatureCollection = FeatureCollection<Point, { id: string }>;

/** The tracks that the hook made for the features of `data`. */
export type VehicleTracks<D extends VehicleFeatureCollection> = {
  data: D;
  tracks: ReadonlyMap<string, Track>;
};

function stillTrack(position: Position): Track {
  return makeTrack([position], 0, 0);
}

/** The points of a moving track after its position at `now`. */
function remainingPoints(track: Track, now: number): Position[] {
  if (!isMoving(track, now)) return [];
  const along = distanceAt(track, now);
  return track.points.filter((_, i) => track.distances[i]! > along);
}

function samePosition(a: Position, b: Position): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

function shownIsStale(
  tracks: ReadonlyMap<string, Track>,
  shown: ReadonlyMap<string, Position>,
): boolean {
  for (const [id, track] of tracks) {
    const last = shown.get(id);
    if (!last || !samePosition(last, track.to)) return true;
  }
  return false;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function prefersReducedMotion(): boolean {
  return window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false;
}

function subscribeReducedMotion(onChange: () => void): () => void {
  const query = window.matchMedia?.(REDUCED_MOTION_QUERY);
  query?.addEventListener("change", onChange);
  return () => {
    query?.removeEventListener("change", onChange);
  };
}

/**
 * Returns the vehicle motion to use now. The `vehicleMotion` setting selects
 * animation, but reduced motion and a zoom below `MIN_ANIMATED_ZOOM` use the
 * trail mode.
 */
export function useVehicleMotion(zoom: number): VehicleMotion {
  const setting = useSetting("vehicleMotion");
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion);
  return setting === "animate" && !reducedMotion && zoom >= MIN_ANIMATED_ZOOM ? "animate" : "trail";
}

/**
 * Returns the largest screen distance in pixels between `shown` and the
 * current position of a moving vehicle in the viewport.
 */
function largestVisibleStep(
  map: MaplibreMap,
  tracks: ReadonlyMap<string, Track>,
  shown: ReadonlyMap<string, Position>,
  now: number,
): number {
  const bounds = map.getBounds();
  // Web Mercator at 512 px tiles. The latitude scale uses the map centre.
  const pixelsPerDegree = (512 * 2 ** map.getZoom()) / 360;
  const latScale = 1 / Math.cos((map.getCenter().lat * Math.PI) / 180);
  let largest = 0;
  for (const [id, track] of tracks) {
    if (!isMoving(track, now)) continue;
    const position = positionAt(track, now);
    if (!bounds.contains(position)) continue;
    const last = shown.get(id);
    if (!last) return Number.POSITIVE_INFINITY;
    const dx = (position[0] - last[0]) * pixelsPerDegree;
    const dy = (position[1] - last[1]) * pixelsPerDegree * latScale;
    largest = Math.max(largest, Math.hypot(dx, dy));
  }
  return largest;
}

/**
 * Sets `data` on the GeoJSON source `sourceId`. With `motion` "animate", a
 * vehicle with a new position moves from its shown position to the new one,
 * through the route points in `moves`. The vehicle moves at constant speed
 * until the next position is expected after the duration in `moves`, then
 * slows down to a stop. With "trail", vehicles jump to the new position.
 * Features are matched by `properties.id`. When `updateSource` is false, it only updates the tracks.
 * Returns `getTrack`, which gives the current track of a vehicle at any time, and
 * `snapshot`, which changes on each change of the tracks.
 */
export function useAnimatedVehicleSource<D extends VehicleFeatureCollection>(
  mapRef: { current: MapRef | null },
  sourceId: string,
  data: D,
  moves: ReadonlyMap<string, VehicleMove>,
  ready: boolean,
  motion: VehicleMotion,
  updateSource: boolean,
) {
  const tracks = useRef(new Map<string, Track>());
  const frameId = useRef<number | null>(null);
  /** Positions in the last data given to the source. */
  const shown = useRef(new Map<string, Position>());
  const lastUpdate = useRef(0);
  const [snapshot, setSnapshot] = useState<VehicleTracks<D> | null>(null);

  useEffect(() => {
    if (!ready) return;

    const now = performance.now();
    const animate = motion === "animate" && document.visibilityState === "visible";
    const next = new Map<string, Track>();
    for (const feature of data.features) {
      const id = feature.properties.id;
      const target = feature.geometry.coordinates as Position;
      const existing = tracks.current.get(id);
      // A change to the trail mode ends the moves at their targets.
      if (animate && existing && samePosition(existing.to, target)) {
        next.set(id, existing);
        continue;
      }
      const current = existing ? positionAt(existing, now) : target;
      const jump =
        Math.abs(current[0] - target[0]) > MAX_ANIMATED_MOVE_DEGREES ||
        Math.abs(current[1] - target[1]) > MAX_ANIMATED_MOVE_DEGREES;
      if (!animate || jump) {
        next.set(id, stillTrack(target));
        continue;
      }
      const move = moves.get(id);
      // The route points start at the previous position from the server. They
      // are used only if the vehicle moves from there.
      const via =
        existing && move?.from && samePosition(existing.to, move.from)
          ? [...remainingPoints(existing, now), ...move.via]
          : [];
      const duration = move?.duration ?? DEFAULT_MOVE_INTERVAL_MS;
      next.set(
        id,
        makeTrack([current, ...via, target], now, duration, {
          startSpeed: existing ? speedAt(existing, now) : 0,
          accel: Math.min(MAX_ACCEL_MS, duration / 2),
          brake: Math.min(MAX_BRAKE_MS, duration),
        }),
      );
    }
    tracks.current = next;
    setSnapshot({ data, tracks: next });
    if (!updateSource) return;

    const push = (source: GeoJSONSource, frameTime: number) => {
      const positions = new Map<string, Position>();
      const features = data.features.map((feature): Feature<Point, { id: string }> => {
        const track = tracks.current.get(feature.properties.id);
        if (!track) return feature;
        const position = positionAt(track, frameTime);
        positions.set(feature.properties.id, position);
        return { ...feature, geometry: { type: "Point", coordinates: position } };
      });
      source.setData({ ...data, features });
      shown.current = positions;
      lastUpdate.current = frameTime;
    };

    // The first frame always updates the source, because other properties of
    // the features can change too.
    let force = true;
    const render = () => {
      frameId.current = null;
      const map = mapRef.current?.getMap();
      const source = map?.getSource<GeoJSONSource>(sourceId);
      if (!map || !source) {
        frameId.current = appRequestAnimationFrame(render);
        return;
      }
      const frameTime = performance.now();
      let moving = false;
      for (const track of tracks.current.values()) {
        if (isMoving(track, frameTime)) {
          moving = true;
          break;
        }
      }
      if (!moving) {
        // Move all vehicles, also the ones outside the viewport, to their targets.
        if (force || shownIsStale(tracks.current, shown.current)) push(source, frameTime);
        return;
      }
      if (
        force ||
        (frameTime - lastUpdate.current >= MIN_UPDATE_INTERVAL_MS &&
          largestVisibleStep(map, tracks.current, shown.current, frameTime) >= MIN_STEP_PIXELS)
      ) {
        push(source, frameTime);
        force = false;
      }
      frameId.current = appRequestAnimationFrame(render);
    };

    cancelAnimationOrIdleCallback(frameId.current);
    frameId.current = appRequestAnimationFrame(render);
    return () => {
      cancelAnimationOrIdleCallback(frameId.current);
      frameId.current = null;
    };
  }, [mapRef, sourceId, data, moves, ready, motion, updateSource]);

  const getTrack = useCallback((id: string): Track | undefined => tracks.current.get(id), []);
  return { getTrack, snapshot };
}
