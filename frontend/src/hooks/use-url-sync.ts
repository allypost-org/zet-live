import { useRef, useEffect } from "react";
import { useStore } from "@/store";

function buildUrlParams(): string {
  const { selection, vehicleSelection } = useStore.getState();
  const params = new URLSearchParams();

  if (selection?.type === "vehicle") {
    params.set("vehicle", selection.id);
    if (selection.tripId) params.set("trip", selection.tripId);
    if (vehicleSelection?.followEnabled) params.set("follow", "1");
  } else if (selection?.type === "stop") {
    for (const id of selection.ids) {
      params.append("stop", id);
    }
  } else if (selection?.type === "gbfs-station") {
    params.set("station", selection.id);
  }

  return params.toString();
}

/** The selected item in the URL, without state such as the trip and the follow mode. */
function selectionKey(params: URLSearchParams): string {
  const vehicle = params.get("vehicle");
  if (vehicle) return `vehicle:${vehicle}`;
  const stops = params.getAll("stop");
  if (stops.length > 0) return `stop:${stops.sort().join(",")}`;
  const station = params.get("station");
  return station ? `station:${station}` : "";
}

/**
 * Writes the selection to the URL. A different item gets a new history entry. A change to
 * the same item replaces the entry. After Back or Forward, the URL already matches.
 */
function writeUrl() {
  const current = new URLSearchParams(location.search);
  const search = buildUrlParams();
  if (search === current.toString()) return;

  const url = `${location.pathname}${search ? `?${search}` : ""}${location.hash}`;
  if (selectionKey(new URLSearchParams(search)) === selectionKey(current)) {
    history.replaceState(null, "", url);
  } else {
    history.pushState(null, "", url);
  }
}

function applyUrlParams(params: URLSearchParams) {
  const vehicleParam = params.get("vehicle");
  const tripParam = params.get("trip");
  const followParam = params.get("follow");
  const stopParams = params.getAll("stop");
  const stationParam = params.get("station");

  if (vehicleParam) {
    useStore.getState().selectVehicle(vehicleParam, tripParam ?? "");
    useStore.getState().setFollowEnabled(followParam === "1");
  } else if (stopParams.length > 0) {
    useStore.getState().selectStop(stopParams);
  } else if (stationParam) {
    useStore.getState().selectGbfsStation(stationParam);
  } else {
    useStore.getState().clearSelection();
  }
}

export function useUrlSync() {
  const initializedRef = useRef(false);

  const selection = useStore((s) => s.selection);
  const followEnabled = useStore((s) => s.vehicleSelection?.followEnabled ?? false);

  useEffect(() => {
    if (initializedRef.current) writeUrl();
  }, [selection, followEnabled]);

  useEffect(() => {
    const onPopState = () => {
      applyUrlParams(new URLSearchParams(location.search));
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const simpleStops = useStore((s) => s.simpleStops);
  const gbfsStations = useStore((s) => s.gbfsStations);

  useEffect(() => {
    if (initializedRef.current) return;

    const params = new URLSearchParams(location.search);
    const vehicleParam = params.get("vehicle");
    const stopParams = params.getAll("stop");
    const stationParam = params.get("station");

    const hasStops = Object.keys(simpleStops).length > 0;
    const hasStations = gbfsStations.size > 0;

    if ((vehicleParam || stopParams.length > 0) && !hasStops) return;
    if (stationParam && !vehicleParam && stopParams.length === 0 && !hasStations) return;
    if (vehicleParam || stopParams.length > 0 || stationParam) applyUrlParams(params);

    initializedRef.current = true;
  }, [simpleStops, gbfsStations]);
}
