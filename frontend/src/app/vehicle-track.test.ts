import assert from "node:assert/strict";
import { test } from "node:test";
import { distanceAt, headingAt, makeTrack, speedAt } from "@/app/vehicle-track";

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

void test("a segment shorter than the position error does not change the heading", () => {
  // Moves north, with a 0.2 m step south at each end.
  const step = 1.8e-6;
  const track = makeTrack(
    [
      [0, 0],
      [0, -step],
      [0, 1],
      [0, 1 - step],
    ],
    0,
    1000,
  );
  near(headingAt(track, 0), 0);
  near(headingAt(track, 5000), 0);
});

void test("braking keeps the cruise speed, then stops at the end without a jump", () => {
  const track = makeTrack(
    [
      [0, 0],
      [0, 1],
    ],
    0,
    1000,
    { startSpeed: 0, accel: 0, brake: 1000 },
  );
  const speed = (t: number) => (distanceAt(track, t + 1) - distanceAt(track, t - 1)) / 2;
  near(speed(500), speed(1000));
  near(distanceAt(track, 1000), 2 / 3);
  assert(speed(1998) < speed(1000) / 100);
  near(distanceAt(track, 1999.999), 1);
  near(distanceAt(track, 2000), 1);
});

void test("acceleration starts from zero speed and reaches the cruise speed without a jump", () => {
  const track = makeTrack(
    [
      [0, 0],
      [0, 1],
    ],
    0,
    2000,
    { startSpeed: 0, accel: 1000, brake: 1000 },
  );
  const speed = (t: number) => (distanceAt(track, t + 1) - distanceAt(track, t - 1)) / 2;
  assert(distanceAt(track, 1) < 1e-6);
  near(speed(1000), speed(1500));
  near(speed(1500), speed(2000));
  near(distanceAt(track, 3000), 1);
});

void test("a new move starts at the speed of the previous move", () => {
  const points: [number, number][] = [
    [0, 0],
    [0, 1],
  ];
  const easing = { startSpeed: 0, accel: 1000, brake: 1000 };
  const first = makeTrack(points, 0, 2000, easing);
  const second = makeTrack(points, 2000, 2000, { ...easing, startSpeed: speedAt(first, 2000) });
  near(second.startSpeed, first.speed);
  near(speedAt(second, 2000), first.speed);
  near(speedAt(second, 3000), second.speed);
  near(distanceAt(second, 5000 - 1e-6), 1);
});
