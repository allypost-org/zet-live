import type { Map as MaplibreMap, Point } from "maplibre-gl";
import { createVehicleIcon } from "@/utils/vehicle-icons";
import type { Marker, VehiclePick } from "@/map/vehicle-markers";
import { createOverlayDrawing, type OverlayMarker } from "@/map/vehicle-overlay/drawing";
import { projectMarker, type OverlayView } from "@/map/vehicle-overlay/projection";

export function createVehicleOverlay(map: MaplibreMap, onFailure: () => void) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.vehicleOverlay = "main";
  canvas.className = "pointer-events-none absolute inset-0 h-full w-full";
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");

  let view: OverlayView | undefined;
  let data: readonly Marker[] = [];
  let paintedAt: number | undefined;
  let markers: OverlayMarker[] = [];
  let icons = new Map<string, HTMLCanvasElement>();
  let failed = false;

  function fail(error: unknown) {
    if (failed) return;
    failed = true;
    console.warn("Vehicle canvas fell back to symbols", error);
    onFailure();
  }

  const drawing = createOverlayDrawing(context, (time) => {
    paintedAt = time;
  });

  function onContextLost() {
    fail(new Error("Vehicle canvas context lost"));
  }

  function syncData(resetIcons: boolean) {
    if (!view) return;
    const nextIcons = new Map<string, HTMLCanvasElement>();
    const { dpr } = view;
    try {
      for (const { iconName, icon: descriptor } of data) {
        if (nextIcons.has(iconName)) continue;
        const existing = resetIcons ? undefined : icons.get(iconName);
        if (existing) {
          nextIcons.set(iconName, existing);
          continue;
        }
        const { routeId, color, qBearing } = descriptor;
        const image = createVehicleIcon(routeId, qBearing, color, dpr);
        const icon = document.createElement("canvas");
        icon.width = image.width;
        icon.height = image.height;
        const iconContext = icon.getContext("2d");
        if (!iconContext) throw new Error("Cannot create vehicle icon");
        iconContext.putImageData(image, 0, 0);
        nextIcons.set(iconName, icon);
      }
    } catch (error) {
      fail(error);
      return;
    }
    icons = nextIcons;
    markers = data.map((marker) => {
      const image = icons.get(marker.iconName)!;
      return { ...marker, image, width: image.width / dpr, height: image.height / dpr };
    });
    drawing.setMarkers(markers);
  }

  function syncView() {
    if (failed) return;
    const projection = map.getProjection()?.type;
    if (projection && projection !== "mercator") {
      fail(new Error("Vehicle canvas requires Mercator projection"));
      return;
    }
    const { clientWidth: width, clientHeight: height } = map.getCanvas();
    if (!width || !height) return;
    const dpr = map.getPixelRatio();
    const matrix = Array.from(map.transform.getProjectionDataForCustomLayer(false).mainMatrix);
    if (
      view &&
      view.width === width &&
      view.height === height &&
      view.dpr === dpr &&
      matrix.every((value, index) => value === view?.matrix[index])
    )
      return;

    const pixelRatioChanged = view?.dpr !== dpr;
    view = { width, height, dpr, matrix };
    drawing.setView(view);
    if (pixelRatioChanged) syncData(true);
  }

  canvas.addEventListener("contextlost", onContextLost);
  map.getCanvasContainer().append(canvas);
  map.on("render", syncView);
  syncView();

  return {
    setData(next: readonly Marker[]) {
      if (failed) return;
      data = next;
      syncData(false);
    },
    /** Vehicles whose icon is within `padding` CSS pixels of `point`, top first. */
    pickAll(point: Point, padding: number): VehiclePick[] {
      if (failed || !view || paintedAt === undefined) return [];
      const hits: VehiclePick[] = [];
      for (let i = markers.length - 1; i >= 0; i--) {
        const marker = markers[i]!;
        const center = projectMarker(marker, view, paintedAt);
        if (
          center &&
          Math.abs(center.x - point.x) <= marker.width / 2 + padding &&
          Math.abs(center.y - point.y) <= marker.height / 2 + padding
        ) {
          hits.push(marker);
        }
      }
      return hits;
    },
    remove() {
      map.off("render", syncView);
      canvas.removeEventListener("contextlost", onContextLost);
      drawing.remove();
      canvas.remove();
    },
  };
}
