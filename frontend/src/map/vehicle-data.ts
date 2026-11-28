import type { VehicleV1 } from "@/app/entity/v1/vehicle";
import type { VehicleMove } from "@/hooks/use-animated-vehicle-source";
import { DEFAULT_MOVE_INTERVAL_MS } from "@/app/vehicle-move-interval";
import { quantizeBearing, vehicleIconName } from "@/utils/vehicle-icons";

export function buildVehiclesGeoJson(
  vehicles: Map<string, VehicleV1>,
  selectedVehicleId: string | null,
  selectedStopTripIds: Set<string> | null,
  searchMatchedVehicleIds: Set<string> | null,
) {
  const all = Array.from(vehicles.values());
  const filtered = searchMatchedVehicleIds
    ? all.filter((v) => searchMatchedVehicleIds.has(v.getMapId()))
    : all;
  return {
    type: "FeatureCollection" as const,
    features: filtered.map((v) => {
      const isFollowing =
        selectedVehicleId === v.id || (selectedStopTripIds?.has(v.tripId) ?? false);
      const hasFollowing = selectedVehicleId !== null || selectedStopTripIds !== null;
      const isBus = v.routeId.length > 2;
      const color = isBus ? "blue" : "red";
      const qBearing = quantizeBearing(v.bearing);

      return {
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [v.lng, v.lat] as [number, number] },
        properties: {
          id: v.id,
          tripId: v.tripId,
          vehicleType: isBus ? ("bus" as const) : ("tram" as const),
          routeId: v.routeId,
          themeColor: color,
          qBearing,
          bearing: v.bearing,
          iconName: vehicleIconName(v.routeId, color, qBearing),
          followingState: isFollowing ? 1 : hasFollowing ? 2 : 0,
          sortKey: isFollowing ? 2 : hasFollowing ? 0 : 1,
        },
      };
    }),
  };
}

export function buildVehicleMoves(
  vehicles: Map<string, VehicleV1>,
  moveIntervals: ReadonlyMap<string, number>,
): Map<string, VehicleMove> {
  const moves = new Map<string, VehicleMove>();
  for (const v of vehicles.values()) {
    moves.set(v.id, {
      duration: moveIntervals.get(v.id) ?? DEFAULT_MOVE_INTERVAL_MS,
      from: v.prevLat !== null && v.prevLng !== null ? [v.prevLng, v.prevLat] : null,
      via: v.path,
    });
  }
  return moves;
}

export type VehiclesGeoJson = ReturnType<typeof buildVehiclesGeoJson>;
