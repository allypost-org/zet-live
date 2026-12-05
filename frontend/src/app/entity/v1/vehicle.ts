import { getT, type TFn } from "@/i18n";
import type { Vehicle } from "@/gen/zet/v1/api_pb";
import { toLngLat, type LngLat } from "./coordinate";

export class VehicleV1 {
  id: string;
  routeId: string;
  routeLongName: string | null;
  tripHeadsign: string | null;
  tripId: string;
  lat: number;
  lng: number;
  prevLat: number | null;
  prevLng: number | null;
  bearing: number | null;
  nextStopId: string | null;
  nextStopSequence: number | null;
  nextStopArrivalDelay: number | null;
  nextStopArrivalTime: number | null;
  /** Route points between the previous and the current position. */
  path: LngLat[];

  public constructor(data: Vehicle) {
    this.id = data.id;
    this.routeId = data.routeId;
    this.routeLongName = data.routeLongName ?? null;
    this.tripHeadsign = data.tripHeadsign ?? null;
    this.tripId = data.tripId;
    this.lat = data.latitude;
    this.lng = data.longitude;
    this.prevLat = data.prevLatitude ?? null;
    this.prevLng = data.prevLongitude ?? null;
    this.bearing = data.bearing ?? null;
    this.nextStopId = data.nextStopId ?? null;
    this.nextStopSequence = data.nextStopSequence ?? null;
    this.nextStopArrivalDelay = data.nextStopArrivalDelay ?? null;
    this.nextStopArrivalTime = data.nextStopArrivalTime ?? null;
    this.path = data.path.map(toLngLat);
  }

  public toJSON() {
    return {
      id: this.id,
      routeId: this.routeId,
      routeLongName: this.routeLongName,
      tripHeadsign: this.tripHeadsign,
      tripId: this.tripId,
      latitude: this.lat,
      longitude: this.lng,
      prevLat: this.prevLat,
      prevLng: this.prevLng,
      bearing: this.bearing,
      nextStopId: this.nextStopId,
      nextStopSequence: this.nextStopSequence,
      nextStopArrivalDelay: this.nextStopArrivalDelay,
      nextStopArrivalTime: this.nextStopArrivalTime,
      path: this.path,
    };
  }

  public getDisplayName(t: TFn = getT()): string {
    return (
      this.tripHeadsign?.trim() ||
      this.routeLongName?.trim() ||
      t("entity.routeFallback", { id: this.routeId })
    );
  }

  public getMapId() {
    return `vehicle-${this.id}`;
  }
}
