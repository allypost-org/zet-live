import type { Map as MaplibreMap, Point } from "maplibre-gl";
import { vehicleIconSize } from "@/utils/vehicle-icons";
import type { Marker, VehiclePick } from "@/map/vehicle-markers";
import { createOverlayDrawing, type OverlayMarker } from "@/map/vehicle-overlay/drawing";
import { projectMarker, type OverlayView } from "@/map/vehicle-overlay/projection";
import { createIconCache } from "@/map/vehicle-overlay/icon-cache";

/**
 * Memory limit for cached vehicle icons. An icon with a three-character label uses about
 * 12 KB at pixel ratio 1, 50 KB at 2, and 110 KB at 3.
 */
const MAX_ICON_BYTES = 32 * 1024 * 1024;
/** A new icon takes about 0.25 ms to draw on a desktop, and more on a phone. */
const MAX_NEW_ICONS_PER_FRAME = 4;

export function createVehicleOverlay(map: MaplibreMap, onFailure: () => void) {
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.vehicleOverlay = "main";
  canvas.className = "pointer-events-none absolute inset-0 h-full w-full";
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");

  let view: OverlayView | undefined;
  let paintedAt: number | undefined;
  let markers: OverlayMarker[] = [];
  let failed = false;
  const icons = createIconCache<HTMLCanvasElement>({
    maxBytes: MAX_ICON_BYTES,
    maxNewPerFrame: MAX_NEW_ICONS_PER_FRAME,
  });

  function fail(error: unknown) {
    if (failed) return;
    failed = true;
    console.warn("Vehicle canvas fell back to symbols", error);
    onFailure();
  }

  const drawing = createOverlayDrawing(
    context,
    icons,
    (time) => {
      paintedAt = time;
    },
    fail,
  );

  function onContextLost() {
    fail(new Error("Vehicle canvas context lost"));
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
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    const matrix = Array.from(map.transform.getProjectionDataForCustomLayer(false).mainMatrix);
    if (
      view &&
      view.width === width &&
      view.height === height &&
      view.dpr === dpr &&
      view.bearing === bearing &&
      view.pitch === pitch &&
      matrix.every((value, index) => value === view?.matrix[index])
    )
      return;

    if (view && view.dpr !== dpr) {
      icons.clear();
      drawing.resetIcons();
    }
    view = { width, height, dpr, bearing, pitch, matrix };
    drawing.setView(view);
  }

  canvas.addEventListener("contextlost", onContextLost);
  map.getCanvasContainer().append(canvas);
  map.on("render", syncView);
  syncView();

  return {
    setData(next: readonly Marker[]) {
      if (failed) return;
      // The icon size in CSS pixels does not depend on the pixel ratio.
      markers = next.map((marker) => ({
        ...marker,
        ...vehicleIconSize(marker.icon.routeId, true, 1),
      }));
      drawing.setMarkers(markers);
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
