import type { Map as MaplibreMap } from "maplibre-gl";
import { iconFont } from "@/utils/icon-font";

const BEARING_STEP = 12;
const POINT_SPREAD = (50 * Math.PI) / 180;
const POINT_EXTRA_RADIUS = 6;
const BODY_HEIGHT = 32;
const BASE_BODY_WIDTH = 22;
const WIDTH_PER_LABEL_CHAR = 6.2;
const TEXT_SIZE = 14;
const SHAPE_STEPS = 90;

const COLORS: Record<string, string> = {
  red: "#ff0000",
  blue: "#0000ff",
};

function ellipseRadius(angle: number, semiW: number, semiH: number): number {
  return (semiW * semiH) / Math.hypot(semiW * Math.sin(angle), semiH * Math.cos(angle));
}

function normalizeAngle(a: number): number {
  a = a % (2 * Math.PI);
  if (a > Math.PI) a -= 2 * Math.PI;
  return a;
}

export function eggRadius(
  angle: number,
  semiW: number,
  semiH: number,
  pointAngle: number,
  extraR: number,
): number {
  const base = ellipseRadius(angle, semiW, semiH);
  const diff = normalizeAngle(angle - pointAngle);
  if (Math.abs(diff) <= POINT_SPREAD) {
    const t = 1 - Math.abs(diff) / POINT_SPREAD;
    return (1 - t) * base + t * (ellipseRadius(pointAngle, semiW, semiH) + t * t * extraR);
  }
  return base;
}

/** Canvas size of a vehicle icon, in device pixels. Icons with a bearing are larger. */
export function vehicleIconSize(routeId: string, hasBearing: boolean, pixelRatio: number) {
  const dpr = pixelRatio;
  const frame = 2 * (1 * dpr) + 2 * (3 * dpr) + (hasBearing ? 2 * POINT_EXTRA_RADIUS * dpr : 0);
  return {
    width: (BASE_BODY_WIDTH + WIDTH_PER_LABEL_CHAR * routeId.length) * dpr + frame,
    height: BODY_HEIGHT * dpr + frame,
  };
}

/** Draws a vehicle icon on a new canvas. `bearing` is in degrees, clockwise from up. */
export function drawVehicleIcon(
  routeId: string,
  bearing: number | null,
  color: string,
  pixelRatio: number,
): HTMLCanvasElement {
  const dpr = pixelRatio;
  const shadowBlur = 3 * dpr;
  const extraR = POINT_EXTRA_RADIUS * dpr;
  const halfW = ((BASE_BODY_WIDTH + WIDTH_PER_LABEL_CHAR * routeId.length) * dpr) / 2;
  const halfH = (BODY_HEIGHT * dpr) / 2;

  const hasBearing = bearing !== null;
  const pointAngle = hasBearing ? ((bearing - 90) * Math.PI) / 180 : 0;
  const { width: canvasW, height: canvasH } = vehicleIconSize(routeId, hasBearing, dpr);

  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;

  const cx = canvasW / 2;
  const cy = canvasH / 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot create vehicle icon");

  ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
  ctx.shadowBlur = shadowBlur;
  ctx.fillStyle = COLORS[color] ?? "#ff0000";
  ctx.strokeStyle = "rgba(0, 0, 0, 1)";
  ctx.lineWidth = 0.5 * dpr;
  ctx.beginPath();
  if (hasBearing) {
    for (let i = 0; i <= SHAPE_STEPS; i++) {
      const a = pointAngle + (i / SHAPE_STEPS) * 2 * Math.PI;
      const r = eggRadius(a, halfW, halfH, pointAngle, extraR);
      const x = cx + r * Math.cos(a);
      const y = cy + r * Math.sin(a);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  } else {
    ctx.ellipse(cx, cy, halfW, halfH, 0, 0, 2 * Math.PI);
  }
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = "#FFFFFF";
  ctx.font = iconFont(TEXT_SIZE * dpr);
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.shadowColor = "rgba(0, 0, 0, 0.25)";
  ctx.shadowBlur = 2 * dpr;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillText(routeId, cx, cy);

  return canvas;
}

/**
 * Pixels of a vehicle icon, for MapLibre images and DOM canvases. Reading pixels back
 * costs about twice as much as drawing, so the canvas overlay uses `drawVehicleIcon`.
 */
export function createVehicleIcon(
  routeId: string,
  bearing: number | null,
  color: string,
  pixelRatio: number,
): ImageData {
  const canvas = drawVehicleIcon(routeId, bearing, color, pixelRatio);
  return canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
}

export function quantizeBearing(bearing: number | null): number | null {
  if (bearing === null) return null;
  let q = Math.round(bearing / BEARING_STEP) * BEARING_STEP;
  if (q >= 360) q = 0;
  if (q < 0) q += 360;
  return q;
}

export function vehicleIconName(routeId: string, color: string, qBearing: number | null): string {
  return `vehicle-${color}-r${encodeURIComponent(routeId)}-b${qBearing ?? "none"}`;
}

export type VehicleIconDescriptor = {
  routeId: string;
  color: string;
  qBearing: number | null;
};

export function ensureVehicleIcons(map: MaplibreMap, icons: VehicleIconDescriptor[]) {
  const pixelRatio = window.devicePixelRatio || 1;

  for (const icon of icons) {
    const name = vehicleIconName(icon.routeId, icon.color, icon.qBearing);
    if (!map.hasImage(name)) {
      const imageData = createVehicleIcon(icon.routeId, icon.qBearing, icon.color, pixelRatio);
      map.addImage(name, imageData, { pixelRatio });
    }
  }
}
