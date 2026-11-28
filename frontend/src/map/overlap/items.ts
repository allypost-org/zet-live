import type { Map as MaplibreMap, MapGeoJSONFeature, Point } from "maplibre-gl";
import type { VehiclePick } from "@/map/vehicle-markers";
import type { VehicleIconDescriptor } from "@/utils/vehicle-icons";
import { useStore } from "@/store";

/** One selectable thing under a tap. `key` is unique for each thing. */
export type OverlapItem =
  | { kind: "vehicle"; key: string; id: string; tripId: string; icon: VehicleIconDescriptor }
  | {
      kind: "stop";
      key: string;
      ids: string[];
      name: string;
      /** A station feature that stands for several stops. */
      group: boolean;
      bearing: number | null;
    }
  | { kind: "gbfs-station"; key: string; id: string; bikes: number; isRenting: boolean };

/** A label box is much larger than its marker, so a label hit alone is weak evidence. */
const LABEL_LAYER_IDS = new Set(["route-stops-label", "route-station-label"]);

function parseStopIds(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((id) => typeof id === "string")
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function vehicleItem({ id, tripId, icon }: VehiclePick): OverlapItem {
  return { kind: "vehicle", key: `vehicle:${id}`, id, tripId, icon };
}

function featureItem(feature: MapGeoJSONFeature): OverlapItem | null {
  const p = feature.properties as Record<string, unknown>;
  if (feature.layer.id === "vehicle-markers") {
    const { id, tripId, routeId, themeColor, qBearing } = p;
    if (typeof id !== "string" || typeof tripId !== "string" || typeof routeId !== "string") {
      return null;
    }
    return vehicleItem({
      id,
      tripId,
      icon: {
        routeId,
        color: typeof themeColor === "string" ? themeColor : "red",
        qBearing: typeof qBearing === "number" ? qBearing : null,
      },
    });
  }
  if (feature.source === "gbfs-stations") {
    const { id, bikes, isRenting } = p;
    if (typeof id !== "string") return null;
    return {
      kind: "gbfs-station",
      key: `gbfs-station:${id}`,
      id,
      bikes: typeof bikes === "number" ? bikes : 0,
      isRenting: isRenting === true,
    };
  }
  if (feature.source === "route-stops") {
    const ids = parseStopIds(p.ids);
    if (!ids) return null;
    return {
      kind: "stop",
      key: `stop:${ids.join(",")}`,
      ids,
      name: typeof p.name === "string" ? p.name : "",
      group: p.kind === "station",
      bearing: typeof p.bearing === "number" ? p.bearing : null,
    };
  }
  return null;
}

/**
 * Returns the things within `padding` CSS pixels of `point`, without duplicates.
 * Vehicles come first, top first. Things hit only through a label are dropped if
 * something else was hit by its marker.
 */
export function collectOverlapItems(
  map: MaplibreMap,
  point: Point,
  padding: number,
  layers: readonly string[],
  vehicles: readonly VehiclePick[],
): OverlapItem[] {
  const features = map.queryRenderedFeatures(
    [
      [point.x - padding, point.y - padding],
      [point.x + padding, point.y + padding],
    ],
    { layers: layers.filter((id) => map.getLayer(id)) },
  );
  const items = new Map<string, OverlapItem>();
  const labelOnly = new Set<string>();
  for (const vehicle of vehicles) {
    const item = vehicleItem(vehicle);
    items.set(item.key, item);
  }
  for (const feature of features) {
    const item = featureItem(feature);
    if (!item) continue;
    const isLabel = LABEL_LAYER_IDS.has(feature.layer.id);
    if (!items.has(item.key)) {
      items.set(item.key, item);
      if (isLabel) labelOnly.add(item.key);
    } else if (!isLabel) {
      labelOnly.delete(item.key);
    }
  }
  const all = [...items.values()];
  const markers = all.filter((item) => !labelOnly.has(item.key));
  return markers.length > 0 ? markers : all;
}

export function selectOverlapItem(item: OverlapItem, stopBoardFlag: boolean) {
  const state = useStore.getState();
  switch (item.kind) {
    case "vehicle":
      state.selectVehicle(item.id, item.tripId, true);
      return;
    case "gbfs-station":
      state.selectGbfsStation(item.id, true);
      return;
    case "stop": {
      const [only] = item.ids;
      if (
        stopBoardFlag &&
        only !== undefined &&
        item.ids.length === 1 &&
        state.selection?.type === "stop" &&
        state.stopSelection &&
        state.selection.ids.includes(only)
      ) {
        state.focusStop(only);
      } else {
        state.selectStop(item.ids);
      }
    }
  }
}
