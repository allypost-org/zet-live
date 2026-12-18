import assert from "node:assert/strict";
import { test } from "node:test";
import { findLineNeighbors, type LineVehicle } from "@/app/line-neighbors";

const stops = ["a", "b", "c", "d"].map((stopId, i) => ({
  stopId,
  stopSequence: i + 1,
  arrivalTime: null,
}));
const positions = Object.fromEntries(stops.map((s, i) => [s.stopId, { lat: 0, lng: i }]));

function vehicle(
  id: string,
  nextStopId: string | null,
  nextStopSequence: number | null,
  rest: Partial<LineVehicle> = {},
): LineVehicle {
  return {
    id,
    routeId: "5",
    tripId: `trip-${id}`,
    lat: 0,
    lng: 0,
    nextStopId,
    nextStopSequence,
    nextStopArrivalTime: null,
    ...rest,
  };
}

function neighborIds(selected: LineVehicle, others: LineVehicle[]) {
  const { ahead, behind } = findLineNeighbors(selected, [selected, ...others], stops, positions);
  return [ahead?.id ?? null, behind?.id ?? null];
}

void test("the nearest vehicles of the same line and direction are selected", () => {
  const selected = vehicle("me", "c", 3, { lng: 1.5 });
  const others = [
    vehicle("far-ahead", "d", 4, { lng: 2.5 }),
    vehicle("ahead", "c", 3, { lng: 1.9 }),
    vehicle("far-behind", "a", 1),
    // A shorter trip variant has other sequence numbers for the same stops.
    vehicle("behind", "b", 7, { lng: 0.5 }),
    vehicle("other-line", "c", 3, { routeId: "17", lng: 1.6 }),
    vehicle("other-direction", "c-return", 3, { lng: 1.6 }),
    vehicle("unknown", null, null, { lng: 1.6 }),
  ];
  assert.deepEqual(neighborIds(selected, others), ["ahead", "behind"]);
  assert.deepEqual(neighborIds(selected, others.reverse()), ["ahead", "behind"]);
});

void test("vehicles of the other direction at a shared end stop are ignored", () => {
  const selected = vehicle("me", "c", 3);
  assert.deepEqual(
    neighborIds(selected, [vehicle("ending", "a", 4), vehicle("starting", "d", 1)]),
    [null, null],
  );
});

void test("vehicles that wait at the first stop are ordered by departure time", () => {
  const selected = vehicle("me", "a", 1, { nextStopArrivalTime: 200 });
  const others = [
    vehicle("later", "a", 1, { nextStopArrivalTime: 300 }),
    vehicle("unknown-time", "a", 1),
    vehicle("sooner", "a", 1, { nextStopArrivalTime: 100 }),
  ];
  assert.deepEqual(neighborIds(selected, others), ["sooner", "later"]);
});
