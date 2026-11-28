import { headingAt } from "@/app/vehicle-track";
import { projectMarker, type OverlayView } from "@/map/vehicle-overlay/projection";
import {
  easeHeading,
  screenHeading,
  SETTLED_DEGREES,
  turnBetween,
} from "@/map/vehicle-overlay/heading";
import type { IconCache } from "@/map/vehicle-overlay/icon-cache";
import type { Marker } from "@/map/vehicle-markers";
import { drawVehicleIcon, quantizeBearing, vehicleIconName } from "@/utils/vehicle-icons";

const FRAME_INTERVAL = 1000 / 30;

/** `width` and `height` are the CSS size of the largest icon of the marker. */
export type OverlayMarker = Marker & { width: number; height: number };

/** The heading and icon of a marker at its last draw. */
type HeadingState = { heading: number | null; time: number; image: HTMLCanvasElement };

/**
 * Draws markers on `context`. A change of view or markers draws immediately, so that the
 * overlay shows the same camera as the map frame that caused the change. Moving markers
 * draw again at most every `FRAME_INTERVAL`. While view changes arrive more often than
 * that, they also draw the moving markers, and the timed draws stop. Otherwise one frame
 * could draw twice: first on time, then again for the view.
 *
 * A marker points along its track, and eases into each new direction. The timed draws
 * continue until the turns end and `icons` has drawn all deferred icons.
 */
export function createOverlayDrawing(
  context: CanvasRenderingContext2D,
  icons: IconCache<HTMLCanvasElement>,
  onPaint: (time: number) => void,
  onError: (error: unknown) => void,
) {
  let view: OverlayView | undefined;
  let markers: readonly OverlayMarker[] = [];
  let movingUntil = 0;
  let next = 0;
  let paintedAt = Number.NEGATIVE_INFINITY;
  let viewPaintedAt = Number.NEGATIVE_INFINITY;
  let frame: number | null = null;
  const headings = new Map<string, HeadingState>();
  /** True if the last draw left a turn or an icon unfinished. */
  let unsettled = false;

  function markerImage(marker: OverlayMarker, view: OverlayView, time: number) {
    const previous = headings.get(marker.id);
    const target = headingAt(marker.track, time) ?? marker.bearing;
    let heading = target;
    if (target !== null && previous && previous.heading !== null) {
      const eased = easeHeading(previous.heading, target, time - previous.time);
      if (Math.abs(turnBetween(eased, target)) > SETTLED_DEGREES) {
        heading = eased;
        unsettled = true;
      }
    }
    const qBearing =
      heading === null ? null : quantizeBearing(screenHeading(heading, view.bearing, view.pitch));
    const { routeId, color } = marker.icon;
    // A marker without an icon must get one now. The others keep their icon for a
    // frame if the cache defers the new one.
    const image =
      icons.get(
        vehicleIconName(routeId, color, qBearing),
        () => drawVehicleIcon(routeId, qBearing, color, view.dpr),
        previous === undefined,
      ) ?? previous!.image;
    headings.set(marker.id, { heading, time, image });
    return image;
  }

  function paint(time: number) {
    if (!view) return;
    const { width, height, dpr } = view;
    context.clearRect(0, 0, width, height);
    icons.beginFrame();
    unsettled = false;
    try {
      for (const marker of markers) {
        const point = projectMarker(marker, view, time);
        if (!point) continue;
        const image = markerImage(marker, view, time);
        const imageWidth = image.width / dpr;
        const imageHeight = image.height / dpr;
        context.globalAlpha = marker.opacity;
        context.drawImage(
          image,
          point.x - imageWidth / 2,
          point.y - imageHeight / 2,
          imageWidth,
          imageHeight,
        );
      }
    } catch (error) {
      onError(error);
    }
    if (icons.deferred()) unsettled = true;
    context.globalAlpha = 1;
    paintedAt = time;
    onPaint(time);
  }

  function needsFrames(time: number) {
    return time < movingUntil || unsettled;
  }

  function schedule() {
    if (frame === null && view && needsFrames(performance.now())) {
      frame = requestAnimationFrame(tick);
    }
  }

  function paintNow() {
    const time = performance.now();
    paint(time);
    next = time + FRAME_INTERVAL;
    schedule();
  }

  function tick() {
    frame = null;
    if (!view) return;
    const time = performance.now();
    if (time - viewPaintedAt < FRAME_INTERVAL) {
      // The camera moves. The next view change draws the markers.
    } else if (time + 1 >= next) {
      paint(time);
      next += FRAME_INTERVAL;
      if (next <= time) next = time + FRAME_INTERVAL;
    } else if (time >= movingUntil && paintedAt < movingUntil) {
      // Draw the end positions of the moves.
      paint(time);
    }
    if (needsFrames(time)) frame = requestAnimationFrame(tick);
  }

  return {
    setView(nextView: OverlayView) {
      view = nextView;
      const width = Math.round(view.width * view.dpr);
      const height = Math.round(view.height * view.dpr);
      if (width !== context.canvas.width || height !== context.canvas.height) {
        context.canvas.width = width;
        context.canvas.height = height;
      }
      context.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
      paintNow();
      viewPaintedAt = paintedAt;
    },
    setMarkers(nextMarkers: readonly OverlayMarker[]) {
      markers = nextMarkers;
      movingUntil = 0;
      const ids = new Set<string>();
      for (const { id, track } of markers) {
        ids.add(id);
        if (track.distances[track.distances.length - 1]) {
          movingUntil = Math.max(movingUntil, track.start + track.duration);
        }
      }
      for (const id of headings.keys()) {
        if (!ids.has(id)) headings.delete(id);
      }
      paintNow();
    },
    /** Forgets the icons of all markers, for example after a change of pixel ratio. */
    resetIcons() {
      headings.clear();
    },
    remove() {
      if (frame !== null) cancelAnimationFrame(frame);
    },
  };
}
