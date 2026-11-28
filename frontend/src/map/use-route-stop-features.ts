import { useMemo } from "react";
import { boardingLocationLabel } from "@/app/boarding-location";
import { groupStopsIntoStations } from "@/app/stop-stations";
import type { StopV1 } from "@/app/entity/v1/stop";
import type { useStore } from "@/store";

/** Only include `bearing` when it is known: the style filters use `has`. */
function bearingProperty(bearing: number | null | undefined) {
  return bearing === null || bearing === undefined ? {} : { bearing };
}

type Store = ReturnType<typeof useStore.getState>;

type Options = {
  searchMatchedStopIds: Store["searchMatchedStopIds"];
  baseStops: Store["displayedStops"];
  simpleStops: Store["simpleStops"];
  activeStopIds: Store["activeStopIds"];
  showAllStops: boolean;
  nextStopId: string | null;
  selection: Store["selection"];
  stopBoardFlag: boolean;
  focusedStopId: string | null;
};

export function useRouteStopFeatures({
  searchMatchedStopIds,
  baseStops,
  simpleStops,
  activeStopIds,
  showAllStops,
  nextStopId,
  selection,
  stopBoardFlag,
  focusedStopId,
}: Options) {
  return useMemo(() => {
    const filtered = searchMatchedStopIds
      ? baseStops.filter((s) => s.ids.some((id) => searchMatchedStopIds.has(id)))
      : baseStops;
    const hasActive = activeStopIds.size > 0;
    const isActive = (ids: string[]) =>
      showAllStops && hasActive ? ids.some((id) => activeStopIds.has(id)) : true;

    if (selection === null) {
      const stops = filtered
        .flatMap((group) => group.ids.map((id) => simpleStops[id]))
        .filter((stop): stop is StopV1 => stop !== undefined);
      return {
        type: "FeatureCollection" as const,
        features: groupStopsIntoStations(stops).flatMap((station) => {
          const ids = station.stops.map((stop) => stop.id);
          const single = station.stops.length === 1;
          const stopFeatures = station.stops.map((stop) => ({
            type: "Feature" as const,
            properties: {
              kind: "stop",
              labelled: single,
              name: station.name,
              isNext: false,
              ids: JSON.stringify([stop.id]),
              active: isActive([stop.id]),
              ...bearingProperty(stop.bearing),
            },
            geometry: { type: "Point" as const, coordinates: [stop.lng, stop.lat] },
          }));
          if (single) return stopFeatures;
          const center = [station.lng, station.lat];
          return [
            ...station.stops.map((stop) => ({
              type: "Feature" as const,
              properties: { kind: "connector", active: isActive([stop.id]) },
              geometry: {
                type: "LineString" as const,
                coordinates: [[stop.lng, stop.lat], center],
              },
            })),
            ...stopFeatures,
            {
              type: "Feature" as const,
              properties: {
                kind: "station",
                name: station.name,
                isNext: false,
                ids: JSON.stringify(ids),
                active: isActive(ids),
              },
              geometry: { type: "Point" as const, coordinates: center },
            },
          ];
        }),
      };
    }

    return {
      type: "FeatureCollection" as const,
      features: filtered.map((stop) => ({
        type: "Feature" as const,
        properties: {
          kind: "stop",
          labelled: true,
          name:
            stopBoardFlag && selection.type === "stop" && selection.ids.length > 1
              ? `${boardingLocationLabel(selection.ids.indexOf(stop.ids[0]!))} \u00B7 ${stop.name}`
              : stop.name,
          focused: focusedStopId !== null && stop.ids.includes(focusedStopId),
          ids: JSON.stringify(stop.ids),
          isNext: nextStopId !== null && stop.ids.includes(nextStopId),
          active: isActive(stop.ids),
          ...bearingProperty(stop.ids.length === 1 ? simpleStops[stop.ids[0]!]?.bearing : null),
        },
        geometry: {
          type: "Point" as const,
          coordinates: [stop.lng, stop.lat],
        },
      })),
    };
  }, [
    baseStops,
    simpleStops,
    nextStopId,
    searchMatchedStopIds,
    activeStopIds,
    showAllStops,
    selection,
    stopBoardFlag,
    focusedStopId,
  ]);
}
