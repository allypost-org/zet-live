import assert from "node:assert/strict";
import { test } from "node:test";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { VehicleSchema } from "@/gen/zet/v1/api_pb";
import { ServerMessageSchema } from "@/gen/zet/v1/websocket_pb";
import { decodeServerMessage } from "./message";

function decodeVehicles(vehicles: MessageInitShape<typeof VehicleSchema>[]) {
  const frame = toBinary(
    ServerMessageSchema,
    create(ServerMessageSchema, { message: { case: "vehicles", value: { vehicles } } }),
  );
  const message = decodeServerMessage(frame);
  assert(message.case === "vehicles");
  return message.value.vehicles;
}

void test("removes vehicles and paths that have invalid positions", () => {
  const valid = { longitude: 16, latitude: 45.5 };
  const vehicles = decodeVehicles([
    { id: "valid", ...valid, path: Array(256).fill(valid) },
    { id: "long path", ...valid, path: Array(257).fill(valid) },
    { id: "infinite path", ...valid, path: [valid, { longitude: 16, latitude: Infinity }] },
    { id: "path out of range", ...valid, path: [{ longitude: 16, latitude: 91 }] },
    { id: "not a number", longitude: NaN, latitude: 45.5 },
  ]);

  assert.deepEqual(
    vehicles.map((vehicle) => [vehicle.id, vehicle.path.length]),
    [
      ["valid", 256],
      ["long path", 0],
      ["infinite path", 0],
      ["path out of range", 0],
    ],
  );
});
