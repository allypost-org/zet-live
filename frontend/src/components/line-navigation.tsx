import { useMemo } from "react";
import type { VehicleV1 } from "@/app/entity/v1/vehicle";
import type { TripStopTimeEntry } from "@/app/trip-stop-times";
import { findLineNeighbors } from "@/app/line-neighbors";
import { ACTION_BUTTON_CLASS, ICON_PROPS } from "@/components/sheet-actions";
import { useT } from "@/i18n";
import { useStore } from "@/store";
import { cn } from "@/utils/style";

type Props = {
  vehicle: VehicleV1;
  /** Stops of the trip of `vehicle`, or null while they load. */
  tripStopTimes: TripStopTimeEntry[] | null;
};

/**
 * Buttons that select the adjacent live vehicles on the same line and direction. The
 * order is that of a person at a stop: the previous vehicle is ahead, the next is behind.
 */
export function LineNavigation({ vehicle, tripStopTimes }: Props) {
  const t = useT();
  const vehicles = useStore((s) => s.vehicles);
  const simpleStops = useStore((s) => s.simpleStops);
  const selectVehicle = useStore((s) => s.selectVehicle);

  const { ahead, behind } = useMemo(
    () => findLineNeighbors(vehicle, vehicles.values(), tripStopTimes ?? [], simpleStops),
    [vehicle, vehicles, tripStopTimes, simpleStops],
  );

  const select = (target: VehicleV1 | null) => {
    if (target) selectVehicle(target.id, target.tripId, true);
  };
  const previousLabel = t("vehicle.previousOnLine", { route: vehicle.routeId });
  const nextLabel = t("vehicle.nextOnLine", { route: vehicle.routeId });

  // While the stops load, the empty row stays so that the stop list does not move.
  if (tripStopTimes && !ahead && !behind) return null;

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-2">
      <button
        type="button"
        aria-label={previousLabel}
        title={previousLabel}
        onClick={() => {
          select(ahead);
        }}
        className={cn(ACTION_BUTTON_CLASS, ahead === null && "invisible")}
      >
        <svg {...ICON_PROPS} aria-hidden="true">
          <polyline points="15 18 9 12 15 6" />
        </svg>
        {t("vehicle.previous")}
      </button>
      <button
        type="button"
        aria-label={nextLabel}
        title={nextLabel}
        onClick={() => {
          select(behind);
        }}
        className={cn(ACTION_BUTTON_CLASS, behind === null && "invisible")}
      >
        {t("vehicle.next")}
        <svg {...ICON_PROPS} aria-hidden="true">
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>
    </div>
  );
}
