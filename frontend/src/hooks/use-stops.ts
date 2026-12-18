import { apiFetchMessage } from "@/app/entity/v1/api";
import { hasValidPosition, toLngLat } from "@/app/entity/v1/coordinate";
import {
  dateFromUnix,
  toDeparture,
  toStopArrivalTime,
  type Departure,
} from "@/app/entity/v1/schedule";
import {
  StopDeparturesSchema,
  StopTripsSchema,
  TripInfoSchema,
  TripStopTimesSchema,
  type GbfsStation,
  type TripStopTime,
  type Vehicle,
} from "@/gen/zet/v1/api_pb";
import { VehicleV1 } from "@/app/entity/v1/vehicle";
import { StopV1 } from "@/app/entity/v1/stop";
import { GbfsStationV1 } from "@/app/entity/v1/gbfs-station";
import { API_URL } from "@/app/consts";
import {
  useStore,
  type VehicleLocationPair,
  type VehicleSelection,
  type StopSelection,
  updateMaxBounds,
} from "@/store";
import type { StopsUpdateResponse } from "@/app/entity/shared";
import {
  buildRouteDisplayedStops,
  patchTripStopTimesFromVehicle,
  type TripStopTimeEntry,
} from "@/app/trip-stop-times";
import { stopDeparturesEnabled } from "@/feature-flags-store";
import { createMoveIntervalState, observeVehiclePositions } from "@/app/vehicle-move-interval";
import { toast } from "sonner";
import { getT } from "@/i18n";

function vehicleMapKey(id: string) {
  return `vehicle-${id}`;
}

function patchVehicleSelection(patch: Partial<VehicleSelection>) {
  const vs = useStore.getState().vehicleSelection;
  if (!vs) return;
  useStore.setState({ vehicleSelection: { ...vs, ...patch } });
}

function patchStopSelection(patch: Partial<StopSelection>) {
  const ss = useStore.getState().stopSelection;
  if (!ss) return;
  useStore.setState({ stopSelection: { ...ss, ...patch } });
}

function sameStopIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

export function handleStopsUpdate(response: StopsUpdateResponse) {
  const stops = response.stops.map((s) => new StopV1(s));

  useStore.setState({
    simpleStops: Object.fromEntries(stops.map((stop) => [stop.id, stop])),
    stopBounds: response.bounds,
  });
  updateMaxBounds();

  const state = useStore.getState();
  const useGrouped = state.selection === null;
  useStore.setState({
    stopsGrouped: response.grouped,
    displayedStops: useGrouped ? response.grouped : state.displayedStops,
  });
}

const moveIntervalState = createMoveIntervalState();

export function handleVehicles(vehicles: Vehicle[]) {
  const currentMap = useStore.getState().vehicles;
  const locationPairs: VehicleLocationPair[] = [];

  let minLat = 89.5;
  let maxLat = -89.5;
  let minLng = 89.5;
  let maxLng = -89.5;

  const newMap = new Map<string, VehicleV1>();

  for (const data of vehicles) {
    const vehicle = new VehicleV1(data);
    const key = vehicle.getMapId();

    const prev = currentMap.get(key) ?? vehicle;
    if (prev.prevLat !== null && prev.prevLng !== null) {
      const isBus = vehicle.routeId.length > 2;
      locationPairs.push({
        from: [prev.prevLng, prev.prevLat],
        to: [vehicle.lng, vehicle.lat],
        color: isBus ? "#00f" : "#f00",
        vehicleType: isBus ? "bus" : "tram",
      });
    }

    newMap.set(key, vehicle);

    minLat = Math.min(minLat, vehicle.lat);
    maxLat = Math.max(maxLat, vehicle.lat);
    minLng = Math.min(minLng, vehicle.lng);
    maxLng = Math.max(maxLng, vehicle.lng);
  }

  const state = useStore.getState();
  let selection = state.selection;
  let vehicleSelection = state.vehicleSelection;

  if (selection?.type === "vehicle" && vehicleSelection) {
    const vehicle = newMap.get(vehicleMapKey(selection.id));
    if (vehicle?.tripId && vehicle.tripId !== selection.tripId) {
      // The vehicle started another trip. The new selection loads the data of that trip.
      selection = { ...selection, tripId: vehicle.tripId };
      vehicleSelection = {
        ...vehicleSelection,
        route: null,
        tripStopTimes: null,
        fetchError: null,
      };
    } else if (vehicle?.tripId) {
      const patched = patchTripStopTimesFromVehicle(
        vehicleSelection.tripStopTimes,
        vehicle.nextStopSequence,
        vehicle.nextStopArrivalTime,
      );
      if (patched !== vehicleSelection.tripStopTimes) {
        vehicleSelection = { ...vehicleSelection, tripStopTimes: patched };
      }
    }
  }

  const vehicleMoveIntervals = observeVehiclePositions(
    moveIntervalState,
    Array.from(newMap.values(), (v) => ({ id: v.id, lat: v.lat, lng: v.lng })),
    performance.now(),
  );

  useStore.setState({
    vehicles: newMap,
    vehicleMoveIntervals,
    vehicleBounds: [
      [minLng, minLat],
      [maxLng, maxLat],
    ],
    deltaMoveLines: locationPairs,
    ...(selection !== state.selection ? { selection } : {}),
    ...(vehicleSelection !== state.vehicleSelection ? { vehicleSelection } : {}),
  });
  updateMaxBounds();

  const now = Date.now();
  const sel = useStore.getState().selection;

  if (sel?.type === "stop" && stopDeparturesEnabled()) {
    if (now - lastStopDeparturesRefresh >= STOP_DEPARTURES_REFRESH_INTERVAL) {
      lastStopDeparturesRefresh = now;
      void refreshStopDepartures(sel.ids);
    }
  } else if (now - lastStopTimesRefresh >= STOP_TIMES_REFRESH_INTERVAL) {
    lastStopTimesRefresh = now;

    if (sel?.type === "vehicle" && sel.tripId) {
      void refreshTripStopTimes(sel.tripId);
    } else if (sel?.type === "stop") {
      void refreshStopArrivalTimes(sel.ids);
    }
  }
}

function recomputeGbfsBounds(
  stations: Map<string, GbfsStationV1>,
): [[number, number], [number, number]] {
  let minLat = 89.5;
  let maxLat = -89.5;
  let minLng = 89.5;
  let maxLng = -89.5;
  let hasAny = false;

  for (const s of stations.values()) {
    hasAny = true;
    minLat = Math.min(minLat, s.lat);
    maxLat = Math.max(maxLat, s.lat);
    minLng = Math.min(minLng, s.lng);
    maxLng = Math.max(maxLng, s.lng);
  }

  if (!hasAny) {
    return [
      [89.5, 89.5],
      [-89.5, -89.5],
    ];
  }

  return [
    [minLng, minLat],
    [maxLng, maxLat],
  ];
}

export function handleGbfsStations(stations: GbfsStation[]) {
  const newMap = new Map<string, GbfsStationV1>();
  for (const data of stations) {
    const station = new GbfsStationV1(data);
    newMap.set(station.getMapId(), station);
  }

  useStore.setState({
    gbfsStations: newMap,
    gbfsBounds: recomputeGbfsBounds(newMap),
  });
  updateMaxBounds();
}

function toTripStopTime({ stopId, stopSequence, arrivalTime }: TripStopTime): TripStopTimeEntry {
  return { stopId, stopSequence, arrivalTime: arrivalTime ?? null };
}

let followingRouteAbort: AbortController | null = null;
let followingRouteRefreshAbort: AbortController | null = null;

export async function fetchFollowingRoute(tripId: string) {
  followingRouteAbort?.abort();
  followingRouteRefreshAbort?.abort();
  followingRouteAbort = new AbortController();
  const { signal } = followingRouteAbort;

  const isStale = () => {
    const sel = useStore.getState().selection;
    return sel?.type !== "vehicle" || sel.tripId !== tripId;
  };

  const result = await apiFetchMessage(
    `${API_URL}/v1/schedule/trip-info/${tripId}`,
    TripInfoSchema,
    { signal },
  );

  if (signal.aborted || isStale()) return;

  if (result.error) {
    const { error } = result.error;
    const isNotFound = result.error.status === 404;

    if (!isNotFound) {
      toast.error(getT()("stops.toast.loadTripFailed"), { description: error });
    }

    const state = useStore.getState();
    const vehicle =
      state.selection?.type === "vehicle"
        ? state.vehicles.get(vehicleMapKey(state.selection.id))
        : null;

    let fallbackStops: { name: string; lat: number; lng: number; ids: string[] }[] = [];

    if (vehicle?.nextStopId) {
      const stop = state.simpleStops[vehicle.nextStopId];
      if (stop) {
        fallbackStops = [{ name: stop.name, lat: stop.lat, lng: stop.lng, ids: [stop.id] }];
      }
    }

    useStore.setState({ displayedStops: fallbackStops });
    patchVehicleSelection({
      route: null,
      tripStopTimes: null,
      fetchError: isNotFound ? { key: "stops.tripFetchError" } : error,
    });
    return;
  }

  const { path, partial } = result.data;
  const simpleStops = useStore.getState().simpleStops;
  const tripStopTimes = result.data.stopTimes.map(toTripStopTime);

  useStore.setState({
    displayedStops: buildRouteDisplayedStops(tripStopTimes, simpleStops),
  });
  patchVehicleSelection({
    route: path.filter(hasValidPosition).map(toLngLat),
    tripStopTimes,
    fetchError: partial ? { key: "stops.tripPartialNotice" } : null,
  });
}

let stopTripsAbort: AbortController | null = null;
let stopTripsRefreshAbort: AbortController | null = null;

let lastStopTimesRefresh = 0;
const STOP_TIMES_REFRESH_INTERVAL = 15_000;
let lastStopDeparturesRefresh = 0;
const STOP_DEPARTURES_REFRESH_INTERVAL = 15_000;

async function refreshTripStopTimes(tripId: string) {
  followingRouteRefreshAbort?.abort();
  followingRouteRefreshAbort = new AbortController();
  const { signal } = followingRouteRefreshAbort;

  const isStale = () => {
    const sel = useStore.getState().selection;
    return sel?.type !== "vehicle" || sel.tripId !== tripId;
  };

  const result = await apiFetchMessage(
    `${API_URL}/v1/schedule/trip-stop-times/${tripId}`,
    TripStopTimesSchema,
    { signal },
  );

  if (signal.aborted || isStale()) return;

  if (result.error) {
    if (result.error.status !== 404) {
      console.error("Failed to refresh trip stop times:", result.error.error);
    }
    return;
  }

  patchVehicleSelection({ tripStopTimes: result.data.stopTimes.map(toTripStopTime) });
}

async function refreshStopArrivalTimes(stopIds: string[]) {
  stopTripsRefreshAbort?.abort();
  stopTripsRefreshAbort = new AbortController();
  const { signal } = stopTripsRefreshAbort;

  const isStale = () => {
    const sel = useStore.getState().selection;
    return stopDeparturesEnabled() || sel?.type !== "stop" || !sameStopIds(sel.ids, stopIds);
  };

  const queryParams = new URLSearchParams();
  for (const stopId of stopIds) {
    queryParams.append("stop", stopId);
  }

  const result = await apiFetchMessage(
    `${API_URL}/v1/schedule/stop-trips?${queryParams.toString()}`,
    StopTripsSchema,
    { signal },
  );

  if (signal.aborted || isStale()) return;

  if (result.error) {
    if (result.error.status === 404) {
      patchStopSelection({ fetchError: result.error.error });
    } else {
      toast.error(getT()("stops.toast.refreshArrivalsFailed"), { description: result.error.error });
    }
    return;
  }

  patchStopSelection({
    arrivalTimes: result.data.arrivals.map(toStopArrivalTime),
    fetchError: null,
  });
}

let stopDeparturesAbort: AbortController | null = null;
let stopDeparturesRefreshAbort: AbortController | null = null;

async function loadStopDepartureBoards(stopIds: string[], signal: AbortSignal, silent: boolean) {
  const isStale = () => {
    const sel = useStore.getState().selection;
    return !stopDeparturesEnabled() || sel?.type !== "stop" || !sameStopIds(sel.ids, stopIds);
  };
  let notified = false;

  await Promise.all(
    stopIds.map(async (stopId) => {
      const queryParams = new URLSearchParams({ stop: stopId });
      const result = await apiFetchMessage(
        `${API_URL}/v1/schedule/stop-departures?${queryParams.toString()}`,
        StopDeparturesSchema,
        { signal },
      );
      if (signal.aborted || isStale()) return;

      const current = useStore.getState().stopSelection;
      if (!current) return;
      const departureBoards = current.departureBoards.map((board) => {
        if (board.stopId !== stopId) return board;
        if (result.error) {
          const permanent = [400, 401, 403, 404, 422].includes(result.error.status);
          return {
            ...board,
            fetchError: result.error.error,
            ...(permanent ? { departures: null, scheduleEnd: null, lastUpdated: null } : {}),
          };
        }
        const { scheduleEnd } = result.data;
        const departures = result.data.departures.map(toDeparture);
        return {
          ...board,
          departures,
          destinations: [...new Set([...board.destinations, ...departures.map((d) => d.headsign)])]
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b)),
          routes: [...new Set([...board.routes, ...departures.map((d) => d.routeId)])].sort(
            (a, b) => a.localeCompare(b, undefined, { numeric: true }),
          ),
          scheduleEnd: scheduleEnd === undefined ? null : dateFromUnix(scheduleEnd),
          lastUpdated: Date.now(),
          fetchError: null,
        };
      });
      const tripIds = new Set(
        departureBoards.flatMap((board) =>
          (board.departures ?? [])
            .filter((d): d is Extract<Departure, { kind: "live" }> => d.kind === "live")
            .map((d) => d.tripId),
        ),
      );
      patchStopSelection({ departureBoards, tripIds });
      if (result.error && !silent && !notified && result.error.status !== 404) {
        notified = true;
        toast.error(getT()("stops.toast.loadDeparturesFailed"), {
          description: result.error.error,
        });
      }
    }),
  );
}

export async function fetchStopDepartures(stopIds: string[], silent = false) {
  stopDeparturesAbort?.abort();
  stopDeparturesRefreshAbort?.abort();
  stopTripsAbort?.abort();
  stopTripsRefreshAbort?.abort();
  stopDeparturesAbort = new AbortController();
  await loadStopDepartureBoards(stopIds, stopDeparturesAbort.signal, silent);
}

async function refreshStopDepartures(stopIds: string[]) {
  stopDeparturesRefreshAbort?.abort();
  stopDeparturesRefreshAbort = new AbortController();
  await loadStopDepartureBoards(stopIds, stopDeparturesRefreshAbort.signal, true);
}

export async function fetchStopTrips(stopIds: string[]) {
  stopDeparturesAbort?.abort();
  stopDeparturesRefreshAbort?.abort();
  stopTripsAbort?.abort();
  stopTripsRefreshAbort?.abort();
  stopTripsAbort = new AbortController();
  const { signal } = stopTripsAbort;

  const isStale = () => {
    const sel = useStore.getState().selection;
    return stopDeparturesEnabled() || sel?.type !== "stop" || !sameStopIds(sel.ids, stopIds);
  };

  const queryParams = new URLSearchParams();
  for (const stopId of stopIds) {
    queryParams.append("stop", stopId);
  }

  const result = await apiFetchMessage(
    `${API_URL}/v1/schedule/stop-trips?${queryParams.toString()}`,
    StopTripsSchema,
    { signal },
  );

  if (signal.aborted || isStale()) return;

  if (result.error) {
    if (result.error.status === 404) {
      patchStopSelection({ fetchError: result.error.error });
    } else {
      toast.error(getT()("stops.toast.loadTripsFailed"), { description: result.error.error });
    }
    return;
  }

  const { tripIds } = result.data;
  const vehicles = useStore.getState().vehicles;
  const routes = new Set<string>();
  for (const v of vehicles.values()) {
    if (tripIds.includes(v.tripId)) {
      routes.add(v.routeId);
    }
  }
  const sortedRoutes = Array.from(routes).sort((a, b) => {
    const na = parseInt(a, 10);
    const nb = parseInt(b, 10);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return a.localeCompare(b);
  });

  patchStopSelection({
    tripIds: new Set(tripIds),
    routes: sortedRoutes,
    arrivalTimes: result.data.arrivals.map(toStopArrivalTime),
    fetchError: null,
  });
}
