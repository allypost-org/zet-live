import { fromBinary } from "@bufbuild/protobuf";
import type { Vehicle } from "@/gen/zet/v1/api_pb";
import { ServerMessageSchema, type ServerMessage } from "@/gen/zet/v1/websocket_pb";
import { hasValidPosition } from "./coordinate";

export type V1Message = ServerMessage["message"];

/** Maximum path points in a vehicle update. The backend uses the same limit. */
const MAX_PATH_POINTS = 256;

function withValidPath(vehicle: Vehicle): Vehicle {
  const { path } = vehicle;
  const valid = path.length <= MAX_PATH_POINTS && path.every(hasValidPosition);
  return valid ? vehicle : { ...vehicle, path: [] };
}

/** Decodes a WebSocket frame and removes entries that have no valid position. */
export function decodeServerMessage(frame: Uint8Array): V1Message {
  const { message } = fromBinary(ServerMessageSchema, frame);
  switch (message.case) {
    case "vehicles":
      message.value.vehicles = message.value.vehicles.filter(hasValidPosition).map(withValidPath);
      break;
    case "gbfsStations":
      message.value.stations = message.value.stations.filter(hasValidPosition);
      break;
    case "mapStops":
      message.value.stops = message.value.stops.filter(hasValidPosition);
      break;
  }
  return message;
}
