import assert from "node:assert/strict";
import { test } from "node:test";
import { MercatorCoordinate } from "maplibre-gl";
import { makeTrack } from "@/app/vehicle-track";
import { projectMarker } from "@/map/vehicle-overlay/projection";

const matrix = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1, 1, 0, 1];
const view = { matrix, width: 1000, height: 500, dpr: 2, bearing: 0, pitch: 0 };

void test("projects the route bend and keeps the hit rectangle in CSS pixels", () => {
  const bend: [number, number] = [0, 20];
  const track = makeTrack([[0, 0], bend, [0, 40]], 100, 500);
  const marker = { track, width: 40, height: 30 };
  const atBend = projectMarker(marker, view, 350);
  const projected = MercatorCoordinate.fromLngLat(bend);

  assert(atBend);
  assert.equal(atBend.x, 500);
  assert(Math.abs(atBend.y - projected.y * view.height) < 1e-10);

  const atEnd = projectMarker(marker, view, 601);
  assert(atEnd && atEnd.y < atBend.y);
});

void test("does not draw or pick a vehicle behind the camera", () => {
  const track = makeTrack([[0, 0]], 0, 0);
  const behind = [...matrix];
  behind[15] = -1;

  assert.equal(
    projectMarker({ track, width: 40, height: 30 }, { ...view, matrix: behind }, 0),
    undefined,
  );
});
