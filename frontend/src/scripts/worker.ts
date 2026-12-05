import { fromBinary } from "@bufbuild/protobuf";
import { hasValidPosition } from "@/app/entity/v1/coordinate";
import { decodeServerMessage } from "@/app/entity/v1/message";
import type {
  StopData,
  GroupedStop,
  StopsUpdateResponse,
  WorkerResponse,
} from "@/app/entity/shared";
import { MapStopListSchema, type MapStop } from "@/gen/zet/v1/api_pb";

const DEBUG = (import.meta.env.VITE_DEBUG as string | undefined) === "true";

type StopGroup = {
  stops: StopData[];
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
};

const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? "/api";

let cachedStops: StopData[] = [];
let cachedActiveStopIds = new Set<string>();
let cachedGroupedAll: GroupedStop[] = [];
let stopsFetchAbort: AbortController | null = null;

function mergedBboxArea(group: StopGroup, stop: StopData) {
  const minLat = Math.min(group.minLat, stop.lat);
  const maxLat = Math.max(group.maxLat, stop.lat);
  const minLng = Math.min(group.minLng, stop.lng);
  const maxLng = Math.max(group.maxLng, stop.lng);
  return (maxLat - minLat) * (maxLng - minLng);
}

function extendGroup(group: StopGroup, stop: StopData) {
  group.stops.push(stop);
  group.minLat = Math.min(group.minLat, stop.lat);
  group.maxLat = Math.max(group.maxLat, stop.lat);
  group.minLng = Math.min(group.minLng, stop.lng);
  group.maxLng = Math.max(group.maxLng, stop.lng);
}

function computeGroupedStops(stops: StopData[], activeStopIds: Set<string> | null): GroupedStop[] {
  const stopsByName: Record<string, StopData[]> = {};
  for (const stop of stops) {
    if (!stopsByName[stop.name]) {
      stopsByName[stop.name] = [];
    }
    stopsByName[stop.name]!.push(stop);
  }

  const stopsByDistance: Record<string, StopGroup[]> = {};

  for (const [name, nameStops] of Object.entries(stopsByName)) {
    const grouped: StopGroup[] = [];

    for (const stop of nameStops) {
      if (activeStopIds !== null && activeStopIds.size > 0 && !activeStopIds.has(stop.id)) {
        continue;
      }

      const closeEnough = grouped.find((g) => mergedBboxArea(g, stop) < 1e-7);

      if (closeEnough) {
        extendGroup(closeEnough, stop);
        continue;
      }

      grouped.push({
        stops: [stop],
        minLat: stop.lat,
        maxLat: stop.lat,
        minLng: stop.lng,
        maxLng: stop.lng,
      });
    }

    stopsByDistance[name] = grouped;
  }

  return Object.values(stopsByDistance)
    .flatMap((x) => x.map((y) => y.stops))
    .map((a) => {
      const name = a[0]!.name;
      const avgLat = a.reduce((acc, stop) => acc + stop.lat, 0) / a.length;
      const avgLng = a.reduce((acc, stop) => acc + stop.lng, 0) / a.length;
      const ids = a.map((stop) => stop.id);
      return { name, lat: avgLat, lng: avgLng, ids } satisfies GroupedStop;
    });
}

function computeBounds(stops: StopData[]): [[number, number], [number, number]] {
  let minLat = 89.5;
  let maxLat = -89.5;
  let minLng = 89.5;
  let maxLng = -89.5;
  for (const stop of stops) {
    minLat = Math.min(minLat, stop.lat);
    maxLat = Math.max(maxLat, stop.lat);
    minLng = Math.min(minLng, stop.lng);
    maxLng = Math.max(maxLng, stop.lng);
  }
  return [
    [minLng, minLat],
    [maxLng, maxLat],
  ];
}

function toStopData(stop: MapStop): StopData {
  return {
    id: stop.id,
    name: stop.name,
    lat: stop.latitude,
    lng: stop.longitude,
    parentStation: stop.parentStation ?? null,
    bearing: stop.bearing ?? null,
  };
}

function handleProcessedStops(stops: StopData[]): StopsUpdateResponse {
  cachedStops = stops;
  const bounds = computeBounds(stops);
  const active = cachedActiveStopIds.size > 0 ? cachedActiveStopIds : null;
  cachedGroupedAll = computeGroupedStops(stops, null);
  return {
    type: "stops-update",
    stops,
    bounds,
    grouped: computeGroupedStops(stops, active),
    groupedAll: cachedGroupedAll,
    activeStopIds: [...cachedActiveStopIds],
  };
}

function handleActiveStopIds(activeStopIds: string[]): StopsUpdateResponse {
  cachedActiveStopIds = new Set(activeStopIds);
  const active = cachedActiveStopIds.size > 0 ? cachedActiveStopIds : null;
  return {
    type: "stops-update",
    grouped: computeGroupedStops(cachedStops, active),
    activeStopIds,
  };
}

addEventListener("message", (e: MessageEvent) => {
  const message = e.data as { type: string };

  switch (message.type) {
    case "process-message":
      void handleProcessMessage((message as { type: "process-message"; data: Blob }).data);
      return;
    case "start-fetching-stops":
      startFetchingStops();
      return;
    case "stop-fetching-stops":
      stopFetchingStops();
      return;
    default:
      console.error("[WORKER]", "Unknown message type", message.type);
      return;
  }
});

async function handleProcessMessage(eventData: Blob) {
  if (eventData.size === 0) return;

  try {
    const gotEvent = performance.now();
    const message = decodeServerMessage(new Uint8Array(await eventData.arrayBuffer()));

    if (DEBUG) {
      console.log("[WORKER]", "Decoded message", {
        kind: message.case,
        took: performance.now() - gotEvent,
      });
    }

    switch (message.case) {
      case "mapStops":
        postMessage(handleProcessedStops(message.value.stops.map(toStopData)));
        return;
      case "activeStops":
        postMessage(handleActiveStopIds(message.value.stopIds));
        return;
      default:
        postMessage({ type: "processed-message", data: message } satisfies WorkerResponse);
    }
  } catch (error) {
    console.error("[WORKER]", "Failed to process realtime message", error);
  }
}

const STOPS_POLL_MIN_MS = 60_000;
const STOPS_POLL_SPREAD_MS = 60_000;
const STOPS_RETRY_MIN_MS = 5_000;
const STOPS_RETRY_SPREAD_MS = 5_000;

async function fetchAndProcessStops(signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${API_URL}/v1/schedule/simple-stops`, {
      headers: {
        accept: "application/x-protobuf",
      },
      signal,
    });

    if (!response.ok) {
      console.error("[WORKER]", "Stops fetch failed with status", response.status);
      return false;
    }

    const { stops } = fromBinary(MapStopListSchema, new Uint8Array(await response.arrayBuffer()));
    postMessage(handleProcessedStops(stops.filter(hasValidPosition).map(toStopData)));
    return true;
  } catch (err) {
    if (signal.aborted) return false;
    console.error("[WORKER]", "Stops fetch error", err);
    return false;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// One self-perpetuating loop, not an interval that spawns a fresh retry loop on every
// tick. Overlapping loops accumulated during an outage, so request rate grew with the
// length of the outage, and clearing the interval could not cancel the loops already
// running.
function startFetchingStops() {
  stopFetchingStops();
  const abort = new AbortController();
  stopsFetchAbort = abort;
  const { signal } = abort;

  void (async () => {
    while (!signal.aborted) {
      const ok = await fetchAndProcessStops(signal);
      if (signal.aborted) break;
      const min = ok ? STOPS_POLL_MIN_MS : STOPS_RETRY_MIN_MS;
      const spread = ok ? STOPS_POLL_SPREAD_MS : STOPS_RETRY_SPREAD_MS;
      await sleep(min + spread * Math.random(), signal);
    }
  })();
}

function stopFetchingStops() {
  stopsFetchAbort?.abort();
  stopsFetchAbort = null;
}
