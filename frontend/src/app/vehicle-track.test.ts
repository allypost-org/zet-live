import assert from "node:assert/strict";
import { test } from "node:test";
import { headingAt, makeTrack } from "@/app/vehicle-track";

const near = (actual: number | null, expected: number) => {
  assert(actual !== null && Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
};

void test("heading follows the segment at the time and keeps the last one after the end", () => {
  // East for 1 degree of longitude at the equator, then north for 1 degree.
  const track = makeTrack(
    [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
    0,
    1000,
  );
  near(headingAt(track, 250), 90);
  near(headingAt(track, 750), 0);
  near(headingAt(track, 5000), 0);
});

void test("a repeated point uses the earlier segment, and a still track has no heading", () => {
  const track = makeTrack(
    [
      [0, 0],
      [0, -1],
      [0, -1],
    ],
    0,
    1000,
  );
  near(headingAt(track, 5000), 180);
  assert.equal(headingAt(makeTrack([[0, 0]], 0, 0), 0), null);
});
