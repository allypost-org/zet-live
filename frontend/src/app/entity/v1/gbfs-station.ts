import type { GbfsStation } from "@/gen/zet/v1/api_pb";
import { getT } from "@/i18n";

export class GbfsStationV1 {
  id: string;
  name: string | null;
  lat: number;
  lng: number;
  numBikesAvailable: number | null;
  numDocksAvailable: number | null;
  isRenting: boolean;
  isReturning: boolean;
  capacity: number | null;

  public constructor(data: GbfsStation) {
    this.id = data.id;
    this.name = data.name ?? null;
    this.lat = data.latitude;
    this.lng = data.longitude;
    this.numBikesAvailable = data.numBikesAvailable ?? null;
    this.numDocksAvailable = data.numDocksAvailable ?? null;
    this.isRenting = data.isRenting;
    this.isReturning = data.isReturning;
    this.capacity = data.capacity ?? null;
  }

  public getDisplayName(): string {
    return this.name?.trim() || getT()("entity.stationFallback", { id: this.id });
  }

  public getMapId() {
    return `gbfs-station-${this.id}`;
  }
}
