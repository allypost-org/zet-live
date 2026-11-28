import assert from "node:assert/strict";
import { test } from "node:test";
import { easeHeading, screenHeading } from "@/map/vehicle-overlay/heading";

void test("easing turns the short way across north and reaches the target", () => {
  const step = easeHeading(350, 10, 30);
  assert(step > 350 || step < 10, `turned the long way: ${step}`);
  assert(Math.abs(easeHeading(350, 10, 2000) - 10) < 1e-6);
});

void test("screen heading follows the map bearing and pitch", () => {
  assert(Math.abs(screenHeading(90, 90, 0)) < 1e-9);
  // At 60 degrees of pitch, the north part of a north-east heading is half as long.
  const pitched = screenHeading(45, 0, 60);
  assert(Math.abs(pitched - (Math.atan2(1, 0.5) * 180) / Math.PI) < 1e-9);
});
