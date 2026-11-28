import { useEffect, useMemo } from "react";
import type { MapRef } from "react-map-gl/maplibre";
import type { VehicleV1 } from "@/app/entity/v1/vehicle";
import { useStore } from "@/store";
import { ensureStopArrowIcons } from "@/utils/stop-icons";
import {
  ensureVehicleIcons,
  quantizeBearing,
  type VehicleIconDescriptor,
} from "@/utils/vehicle-icons";

function createArrowHeadImage(color: string): Promise<HTMLImageElement> {
  const svg = `
    <svg width="50" height="50" viewBox="0 0 50 50" xmlns="http://www.w3.org/2000/svg">
      <path d="M 10,10 L 40,25 L 10,40 Z" fill="${color}" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
    </svg>
  `;
  const blob = new Blob([svg], { type: "image/svg+xml" });
  const img = new Image(50, 50);
  img.src = URL.createObjectURL(blob);

  return new Promise((resolve) => {
    img.addEventListener("load", () => {
      resolve(img);
    });
  });
}

export function useMapStyleImages(mapRef: { current: MapRef | null }, styleReady: boolean) {
  useEffect(() => {
    if (!styleReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    map.setMaxBounds(useStore.getState().maxBounds);
    ensureStopArrowIcons(map);
    if (map.hasImage("arrow-head")) return;
    let cancelled = false;
    void (async () => {
      const arrowImage = await createArrowHeadImage("#00000077");
      if (!cancelled && !map.hasImage("arrow-head")) {
        map.addImage("arrow-head", arrowImage);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mapRef, styleReady]);
}

export function useVehicleIcons(
  mapRef: { current: MapRef | null },
  vehicles: ReadonlyMap<string, VehicleV1>,
  symbolReady: boolean,
) {
  const vehicleIconsToEnsure = useMemo<VehicleIconDescriptor[]>(() => {
    const unique = new Map<string, VehicleIconDescriptor>();
    for (const v of vehicles.values()) {
      const color = v.routeId.length > 2 ? "blue" : "red";
      const qBearing = quantizeBearing(v.bearing);
      const key = `${v.routeId}|${color}|${qBearing ?? "none"}`;
      if (!unique.has(key)) {
        unique.set(key, {
          routeId: v.routeId,
          color,
          qBearing,
        });
      }
    }
    return [...unique.values()];
  }, [vehicles]);

  useEffect(() => {
    if (!symbolReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    ensureVehicleIcons(map, vehicleIconsToEnsure);
  }, [mapRef, symbolReady, vehicleIconsToEnsure]);
}
