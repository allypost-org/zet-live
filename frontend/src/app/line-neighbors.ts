import type { TripStopTimeEntry } from "@/app/trip-stop-times";
import type { VehicleV1 } from "@/app/entity/v1/vehicle";
import { distance } from "@/app/vehicle-track";

export type LineVehicle = Pick<
  VehicleV1,
  | "id"
  | "routeId"
  | "tripId"
  | "lat"
  | "lng"
  | "nextStopId"
  | "nextStopSequence"
  | "nextStopArrivalTime"
>;

export type LineNeighbors<T> = {
  /** The vehicle directly in front. It serves each stop earlier. */
  ahead: T | null;
  /** The vehicle directly behind. It serves each stop later. */
  behind: T | null;
};

type Progress = {
  stopIndex: number;
  /** Orders the vehicles that have the same next stop. The lowest value is in front. */
  remaining: number;
};

/**
 * Index in `stops` of the next stop of `vehicle`, or null if the vehicle does not travel
 * along `stops`. Each direction of a line has its own stop IDs, except that both can
 * share the stop at the end of the line.
 */
function nextStopIndex(vehicle: LineVehicle, stops: TripStopTimeEntry[]): number | null {
  const { nextStopId, nextStopSequence: sequence } = vehicle;
  const first = stops[0];
  if (nextStopId === null || sequence === null || !first) return null;

  // A circular trip can serve a stop twice. Use the visit with the nearest sequence.
  let index: number | null = null;
  let smallestGap = Infinity;
  stops.forEach((stop, i) => {
    const gap = Math.abs(stop.stopSequence - sequence);
    if (stop.stopId === nextStopId && gap < smallestGap) {
      index = i;
      smallestGap = gap;
    }
  });
  if (index === null) return null;

  const isStarting = sequence <= first.stopSequence;
  // The vehicle ends a trip in the other direction at the first stop.
  if (index === 0 && !isStarting) return null;
  // The vehicle starts a trip in the other direction at the last stop.
  if (index > 0 && index === stops.length - 1 && isStarting) return null;
  return index;
}

function lineProgress(
  vehicle: LineVehicle,
  stops: TripStopTimeEntry[],
  stopPositions: Record<string, { lat: number; lng: number }>,
): Progress | null {
  const stopIndex = nextStopIndex(vehicle, stops);
  if (stopIndex === null) return null;

  // Vehicles that wait at the first stop leave in time order, not in position order.
  if (stopIndex === 0) return { stopIndex, remaining: vehicle.nextStopArrivalTime ?? Infinity };

  const stop = stopPositions[stops[stopIndex]!.stopId];
  return {
    stopIndex,
    remaining: stop ? distance([vehicle.lng, vehicle.lat], [stop.lng, stop.lat]) : Infinity,
  };
}

/** True if `a` is in front of `b`. Vehicle IDs give equal positions a stable order. */
function isAhead(a: Progress, aId: string, b: Progress, bId: string): boolean {
  if (a.stopIndex !== b.stopIndex) return a.stopIndex > b.stopIndex;
  if (a.remaining !== b.remaining) return a.remaining < b.remaining;
  return aId < bId;
}

/**
 * Finds the nearest live vehicles on the same line and in the same direction as
 * `selected`. `stops` are the stops of the trip of `selected`, in travel order.
 */
export function findLineNeighbors<T extends LineVehicle>(
  selected: T,
  vehicles: Iterable<T>,
  stops: TripStopTimeEntry[],
  stopPositions: Record<string, { lat: number; lng: number }>,
): LineNeighbors<T> {
  const own = lineProgress(selected, stops, stopPositions);
  if (!own) return { ahead: null, behind: null };

  let ahead: { vehicle: T; progress: Progress } | null = null;
  let behind: { vehicle: T; progress: Progress } | null = null;
  for (const vehicle of vehicles) {
    if (vehicle.id === selected.id || vehicle.routeId !== selected.routeId) continue;
    const progress = lineProgress(vehicle, stops, stopPositions);
    if (!progress) continue;

    if (isAhead(progress, vehicle.id, own, selected.id)) {
      if (!ahead || isAhead(ahead.progress, ahead.vehicle.id, progress, vehicle.id)) {
        ahead = { vehicle, progress };
      }
    } else if (!behind || isAhead(progress, vehicle.id, behind.progress, behind.vehicle.id)) {
      behind = { vehicle, progress };
    }
  }
  return { ahead: ahead?.vehicle ?? null, behind: behind?.vehicle ?? null };
}
