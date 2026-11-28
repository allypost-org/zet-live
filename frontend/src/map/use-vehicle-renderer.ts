import { useCallback, useEffect, useRef } from "react";
import type { MapRef } from "react-map-gl/maplibre";
import type { Point } from "maplibre-gl";
import type { VehicleTracks } from "@/hooks/use-animated-vehicle-source";
import type { VehiclesGeoJson } from "@/map/vehicle-data";
import type { Marker } from "@/map/vehicle-markers";
import { createVehicleOverlay } from "@/map/vehicle-overlay/overlay";

type Options = {
  mapRef: { current: MapRef | null };
  enabled: boolean;
  vehicles: VehicleTracks<VehiclesGeoJson> | null;
  visible: boolean;
  showTrams: boolean;
  showBuses: boolean;
  searchActive: boolean;
  onFailure: () => void;
};

export function useVehicleRenderer({
  mapRef,
  enabled,
  vehicles,
  visible,
  showTrams,
  showBuses,
  searchActive,
  onFailure,
}: Options) {
  const active = useRef<ReturnType<typeof createVehicleOverlay> | null>(null);
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map || !enabled) return;
    let overlay: ReturnType<typeof createVehicleOverlay>;
    try {
      overlay = createVehicleOverlay(map, onFailure);
    } catch (error) {
      console.warn("Vehicle canvas fell back to symbols", error);
      onFailure();
      return;
    }
    active.current = overlay;

    return () => {
      active.current = null;
      overlay.remove();
    };
  }, [mapRef, enabled, onFailure]);

  useEffect(() => {
    if (!active.current) return;
    const features =
      visible && vehicles
        ? vehicles.data.features
            .filter(({ properties }) => (properties.vehicleType === "bus" ? showBuses : showTrams))
            .sort((a, b) => a.properties.sortKey - b.properties.sortKey)
        : [];
    const markers = features.flatMap(({ properties }): Marker[] => {
      const { id, tripId, iconName, routeId, themeColor, qBearing, bearing, followingState } =
        properties;
      const track = vehicles?.tracks.get(id);
      return track
        ? [
            {
              id,
              tripId,
              iconName,
              icon: { routeId, color: themeColor, qBearing },
              bearing,
              track,
              opacity: !searchActive && followingState === 2 ? 0.1 : 1,
            },
          ]
        : [];
    });
    active.current.setData(markers);
  }, [enabled, vehicles, visible, showTrams, showBuses, searchActive]);

  const pick = useCallback((point: Point) => active.current?.pickAll(point, 0)[0], []);
  const pickAll = useCallback(
    (point: Point, padding: number) => active.current?.pickAll(point, padding) ?? [],
    [],
  );
  return { pick, pickAll };
}
