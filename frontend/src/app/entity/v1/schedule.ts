import type * as pb from "@/gen/zet/v1/api_pb";

export type StopArrivalTime = {
  tripId: string;
  vehicleId: string;
  routeId: string;
  stopId: string;
  arrivalTime: Date | null;
};

export type Departure = {
  routeId: string;
  headsign: string;
  scheduledTime: Date;
  tripId: string;
} & ({ kind: "live"; vehicleId: string; predictedTime: Date } | { kind: "scheduled" });

export function dateFromUnix(seconds: number): Date {
  return new Date(seconds * 1000);
}

export function toStopArrivalTime(arrival: pb.StopArrival): StopArrivalTime {
  const { tripId, vehicleId, routeId, stopId, arrivalTime } = arrival;
  return {
    tripId,
    vehicleId,
    routeId,
    stopId,
    arrivalTime: arrivalTime === undefined ? null : dateFromUnix(arrivalTime),
  };
}

export function toDeparture(departure: pb.Departure): Departure {
  const { routeId, headsign, tripId, live } = departure;
  const trip = { routeId, headsign, tripId, scheduledTime: dateFromUnix(departure.scheduledTime) };
  if (!live) return { ...trip, kind: "scheduled" };
  return {
    ...trip,
    kind: "live",
    vehicleId: live.vehicleId,
    predictedTime: dateFromUnix(live.predictedTime),
  };
}
