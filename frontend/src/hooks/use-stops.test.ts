import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import "@/test-storage";
import { VehicleSchema } from "@/gen/zet/v1/api_pb";
import { useStore } from "@/store";
// Load Sonner before the document stub so its style installer skips DOM access.
import "sonner";

void test("the selection moves to the new trip of the vehicle and keeps the follow state", async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: () => null },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  try {
    const { handleVehicles } = await import("@/hooks/use-stops");
    useStore.getState().selectVehicle("1", "outbound");
    useStore.getState().setFollowEnabled(false);
    const tripStopTimes = [{ stopId: "a", stopSequence: 1, arrivalTime: null }];
    const { vehicleSelection } = useStore.getState();
    assert(vehicleSelection);
    useStore.setState({ vehicleSelection: { ...vehicleSelection, tripStopTimes } });

    const update = (tripId: string) => {
      handleVehicles([create(VehicleSchema, { id: "1", routeId: "5", tripId })]);
      return useStore.getState();
    };

    const sameTrip = update("outbound");
    assert.equal(sameTrip.vehicleSelection?.tripStopTimes, tripStopTimes);

    const newTrip = update("return");
    assert.deepEqual(newTrip.selection, { type: "vehicle", id: "1", tripId: "return" });
    assert.equal(newTrip.vehicleSelection?.tripStopTimes, null);
    assert.equal(newTrip.vehicleSelection?.followEnabled, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    useStore.getState().clearSelection();
  }
});
