import { positionAt, type Track } from "@/app/vehicle-track";

export type OverlayView = {
  matrix: readonly number[];
  width: number;
  height: number;
  dpr: number;
  /** Map bearing and pitch, in degrees. */
  bearing: number;
  pitch: number;
};

type ProjectableMarker = { track: Track; width: number; height: number };

export function projectMarker(marker: ProjectableMarker, view: OverlayView, time: number) {
  const [longitude, latitude] = positionAt(marker.track, time);
  const x = (longitude + 180) / 360;
  const y =
    (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (latitude * Math.PI) / 360))) / 360;
  const m = view.matrix;
  const w = m[3]! * x + m[7]! * y + m[15]!;
  if (w <= 0) return;

  const screenX = (((m[0]! * x + m[4]! * y + m[12]!) / w + 1) * view.width) / 2;
  const screenY = ((1 - (m[1]! * x + m[5]! * y + m[13]!) / w) * view.height) / 2;
  if (
    screenX + marker.width / 2 < 0 ||
    screenX - marker.width / 2 > view.width ||
    screenY + marker.height / 2 < 0 ||
    screenY - marker.height / 2 > view.height
  ) {
    return;
  }
  return { x: screenX, y: screenY };
}
