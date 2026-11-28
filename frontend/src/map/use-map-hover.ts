import { useEffect } from "react";
import type { MapRef } from "react-map-gl/maplibre";
import type { MapMouseEvent, Point } from "maplibre-gl";
import type { VehiclePick } from "@/map/vehicle-markers";

export function useMapHover(
  mapRef: { current: MapRef | null },
  ready: boolean,
  layers: string[],
  pickVehicle: (point: Point) => VehiclePick | undefined,
) {
  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!ready || !map) return;
    const canvas = map.getCanvas();
    const onMove = (e: MapMouseEvent) => {
      const hit =
        pickVehicle(e.point) ??
        map.queryRenderedFeatures(e.point, { layers: layers.filter((id) => map.getLayer(id)) })[0];
      const cursor = hit ? "pointer" : "";
      if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor;
    };
    const onOut = () => {
      canvas.style.cursor = "";
    };
    map.on("mousemove", onMove);
    map.on("mouseout", onOut);
    return () => {
      map.off("mousemove", onMove);
      map.off("mouseout", onOut);
      onOut();
    };
  }, [mapRef, ready, layers, pickVehicle]);
}
