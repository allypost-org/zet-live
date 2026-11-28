import { useEffect, useRef } from "react";
import type { MapRef } from "react-map-gl/maplibre";
import type { FeatureCollection } from "geojson";
import type { GbfsStationV1 } from "@/app/entity/v1/gbfs-station";
import type { VehicleLocationPair } from "@/store";
import { stationIconName } from "@/utils/gbfs-icons";
import {
  appRequestAnimationFrame,
  cancelAnimationOrIdleCallback,
} from "@/utils/polyfill/requestSomeCallback";

export const emptyGeoJSON: FeatureCollection = {
  type: "FeatureCollection",
  features: [],
};

export function buildDeltaMoveFeatures(deltaMoveLines: VehicleLocationPair[]) {
  return {
    type: "FeatureCollection" as const,
    features: deltaMoveLines.map((x) => ({
      type: "Feature" as const,
      properties: { color: x.color, vehicleType: x.vehicleType },
      geometry: {
        type: "LineString" as const,
        coordinates: [x.from, x.to],
      },
    })),
  };
}

export function buildFollowingRouteFeatures(followingRoute: [number, number][] | null) {
  return followingRoute
    ? {
        type: "FeatureCollection" as const,
        features: [
          {
            type: "Feature" as const,
            properties: { color: "#f0f" },
            geometry: {
              type: "LineString" as const,
              coordinates: followingRoute,
            },
          },
        ],
      }
    : emptyGeoJSON;
}

export function buildGbfsStationsGeoJson(
  stations: Map<string, GbfsStationV1>,
  selectedGbfsStationId: string | null,
) {
  const all = Array.from(stations.values());
  return {
    type: "FeatureCollection" as const,
    features: all.map((s) => {
      const bikes = s.numBikesAvailable ?? 0;
      const isSelected = selectedGbfsStationId === s.id;
      return {
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] as [number, number] },
        properties: {
          id: s.id,
          bikes,
          isRenting: s.isRenting,
          iconName: stationIconName(bikes, s.isRenting),
          sortKey: isSelected ? 2 : bikes > 0 ? 1 : 0,
        },
      };
    }),
  };
}

function imperativeSetData(mapRef: { current: MapRef | null }, sourceId: string, data: unknown) {
  const map = mapRef.current?.getMap();
  const source = map?.getSource(sourceId);
  if (source && "setData" in source) {
    (source as { setData: (data: unknown) => void }).setData(data);
    return true;
  }
  return false;
}

export function useRafSetData(
  mapRef: { current: MapRef | null },
  sourceId: string,
  data: unknown,
  ready = true,
) {
  const rafId = useRef<number | null>(null);
  useEffect(() => {
    if (!ready) return;
    if (rafId.current !== null) cancelAnimationOrIdleCallback(rafId.current);
    const captured = data;
    const attempt = () => {
      rafId.current = null;
      if (!mapRef.current) return;
      if (imperativeSetData(mapRef, sourceId, captured)) return;
      rafId.current = appRequestAnimationFrame(attempt);
    };
    rafId.current = appRequestAnimationFrame(attempt);
    return () => {
      if (rafId.current !== null) cancelAnimationOrIdleCallback(rafId.current);
    };
  }, [sourceId, data, mapRef, ready]);
}
