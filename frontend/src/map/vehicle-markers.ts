import type { Track } from "@/app/vehicle-track";
import type { VehicleIconDescriptor } from "@/utils/vehicle-icons";

export type Marker = {
  id: string;
  tripId: string;
  /** Key of `icon`, from `vehicleIconName`. */
  iconName: string;
  icon: VehicleIconDescriptor;
  track: Track;
  opacity: number;
};

export type VehiclePick = Pick<Marker, "id" | "tripId" | "icon">;
