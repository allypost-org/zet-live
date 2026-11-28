import { projectMarker, type OverlayView } from "@/map/vehicle-overlay/projection";
import type { Marker } from "@/map/vehicle-markers";

const FRAME_INTERVAL = 1000 / 30;

export type OverlayMarker = Marker & { image: HTMLCanvasElement; width: number; height: number };

/**
 * Draws markers on `context`. A change of view or markers draws immediately, so that the
 * overlay shows the same camera as the map frame that caused the change. Moving markers
 * draw again at most every `FRAME_INTERVAL`. While view changes arrive more often than
 * that, they also draw the moving markers, and the timed draws stop. Otherwise one frame
 * could draw twice: first on time, then again for the view.
 */
export function createOverlayDrawing(
  context: CanvasRenderingContext2D,
  onPaint: (time: number) => void,
) {
  let view: OverlayView | undefined;
  let markers: readonly OverlayMarker[] = [];
  let movingUntil = 0;
  let next = 0;
  let paintedAt = Number.NEGATIVE_INFINITY;
  let viewPaintedAt = Number.NEGATIVE_INFINITY;
  let frame: number | null = null;

  function paint(time: number) {
    if (!view) return;
    const { width, height } = view;
    context.clearRect(0, 0, width, height);
    for (const marker of markers) {
      const point = projectMarker(marker, view, time);
      if (!point) continue;
      context.globalAlpha = marker.opacity;
      context.drawImage(
        marker.image,
        point.x - marker.width / 2,
        point.y - marker.height / 2,
        marker.width,
        marker.height,
      );
    }
    context.globalAlpha = 1;
    paintedAt = time;
    onPaint(time);
  }

  function schedule() {
    if (frame === null && view && performance.now() < movingUntil) {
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
    if (time < movingUntil) frame = requestAnimationFrame(tick);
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
      for (const { track } of markers) {
        if (track.distances[track.distances.length - 1]) {
          movingUntil = Math.max(movingUntil, track.start + track.duration);
        }
      }
      paintNow();
    },
    remove() {
      if (frame !== null) cancelAnimationFrame(frame);
    },
  };
}
