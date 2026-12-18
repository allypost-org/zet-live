import { useEffect, useMemo, useRef } from "react";
import type { VehicleV1 } from "@/app/entity/v1/vehicle";
import type { TripStopTimeEntry } from "@/app/trip-stop-times";
import { buildArrivalTimeLookup, lookupStopArrivalTime } from "@/app/trip-stop-times";
import {
  appRequestAnimationFrame,
  cancelAnimationOrIdleCallback,
} from "@/utils/polyfill/requestSomeCallback";
import { formatMinutesFromNow, useDateTimeFormatter } from "@/utils/time";
import { renderText, useT, type UiText } from "@/i18n";
import { LineNavigation } from "@/components/line-navigation";
import { CenterIcon, ShareIcon, SheetActions, shareSheetLink } from "@/components/sheet-actions";

type Props = {
  vehicle: VehicleV1;
  displayedStops: { name: string; ids: string[]; stopSequence?: number }[];
  nextStopIndex: number;
  tripStopTimes: TripStopTimeEntry[] | null;
  tripFetchError: UiText | null;
  followEnabled: boolean;
  onToggleFollow: () => void;
  onLocate: () => void;
  onStopClick: (stopIds: string[]) => void;
};

export function VehicleSheet({
  vehicle,
  displayedStops,
  nextStopIndex,
  tripStopTimes,
  tripFetchError,
  followEnabled,
  onToggleFollow,
  onLocate,
  onStopClick,
}: Props) {
  const t = useT();
  const format = useDateTimeFormatter();
  const stopListRef = useRef<HTMLUListElement>(null);
  const nextStopRef = useRef<HTMLLIElement>(null);
  const stopBadges = useMemo(() => {
    const lookup = buildArrivalTimeLookup(tripStopTimes);

    return displayedStops.map((stop, i) => {
      const isNext = i === nextStopIndex;
      const isUpcoming = nextStopIndex >= 0 && i > nextStopIndex;

      if (!isNext && !isUpcoming) return null;

      const arrivalTime =
        isNext && vehicle.nextStopArrivalTime !== null
          ? vehicle.nextStopArrivalTime
          : lookupStopArrivalTime(lookup, stop.ids, stop.stopSequence);

      if (arrivalTime === null) return null;

      const at = new Date(arrivalTime * 1000);

      return {
        iso: at.toISOString(),
        formatted: format.dateTime(at),
        fromNow: formatMinutesFromNow(at),
      };
    });
  }, [displayedStops, nextStopIndex, tripStopTimes, vehicle.nextStopArrivalTime, format]);

  useEffect(() => {
    const list = stopListRef.current;
    const scroller = list?.parentElement;
    if (!list || !scroller) return;

    let timeout: number | null = null;
    const scrollToNextStop = () => {
      cancelAnimationOrIdleCallback(timeout);
      timeout = appRequestAnimationFrame(() => {
        nextStopRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      });
    };

    // The fetched list and the sheet's animated height can settle at different times.
    const observer = new ResizeObserver(scrollToNextStop);
    observer.observe(list);
    observer.observe(scroller);
    scrollToNextStop();

    return () => {
      observer.disconnect();
      cancelAnimationOrIdleCallback(timeout);
    };
  }, [vehicle.id, displayedStops, nextStopIndex]);

  return (
    <div className="flex max-h-full flex-col">
      <LineNavigation vehicle={vehicle} tripStopTimes={tripStopTimes} />
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-3">
        {tripFetchError ? (
          <div className="mx-auto flex w-full items-center justify-center gap-1.5 rounded bg-amber-100 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-900/30 dark:text-amber-200">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0"
            >
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <span className="whitespace-pre-wrap">{renderText(tripFetchError, t)}</span>
          </div>
        ) : null}
        <ul ref={stopListRef} className="bottom-vehicle-stop-list space-y-0.5">
          {displayedStops.map((stop, i) => {
            const isNext = i === nextStopIndex;
            const isPassed = nextStopIndex >= 0 && i < nextStopIndex;
            const arrivalTime = stopBadges[i];

            return (
              <li
                key={`${stop.name}-${i}`}
                ref={isNext ? nextStopRef : undefined}
                data-is-next={isNext ? "true" : undefined}
                className={`hover:bg-surface-hover flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm transition-colors duration-300 hover:transition-none ${
                  isNext
                    ? "bg-primary-container text-on-primary-container font-bold"
                    : isPassed
                      ? "text-on-surface-faint"
                      : "text-on-surface-variant"
                }`}
                onClick={() => {
                  onStopClick(stop.ids);
                }}
              >
                <span className="flex shrink-0 items-center justify-center">
                  {isNext ? (
                    <span className="bg-primary inline-block h-2 w-2 rounded-full" />
                  ) : isPassed ? (
                    <span className="bg-on-surface-faint inline-block h-1 w-1 rounded-full" />
                  ) : (
                    <span className="bg-on-surface-muted inline-block h-1.5 w-1.5 rounded-full" />
                  )}
                </span>
                <span className="min-w-0 truncate">{stop.name}</span>
                {arrivalTime && (
                  <time
                    dateTime={arrivalTime.iso}
                    title={arrivalTime.formatted}
                    className={`ml-auto shrink-0 rounded px-1.5 py-0.5 text-xs font-bold ${
                      isNext ? "bg-primary text-on-primary" : "bg-surface-dim text-on-surface-muted"
                    }`}
                  >
                    {arrivalTime.fromNow}
                  </time>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <SheetActions
        leading={
          <label className="text-on-surface-muted flex cursor-pointer items-center gap-2 text-xs font-semibold select-none">
            {t("vehicle.follow")}
            <button
              role="switch"
              aria-checked={followEnabled}
              type="button"
              onClick={onToggleFollow}
              className={`relative inline-flex h-5 w-9 shrink-0 rounded-full transition-colors ${followEnabled ? "bg-primary" : "bg-on-surface-faint"}`}
            >
              <span
                className={`bg-surface inline-block h-5 w-5 rounded-full shadow-sm transition-transform ${followEnabled ? "translate-x-4" : "translate-x-0"}`}
              />
            </button>
          </label>
        }
        actions={[
          {
            key: "share",
            label: t("actions.share"),
            icon: <ShareIcon />,
            onClick: () => {
              const params = new URLSearchParams({ vehicle: vehicle.id });
              if (vehicle.tripId) params.set("trip", vehicle.tripId);
              shareSheetLink(`[${vehicle.routeId}] ${vehicle.getDisplayName()}`, params);
            },
          },
          {
            key: "center",
            label: t("actions.center"),
            icon: <CenterIcon />,
            onClick: onLocate,
          },
        ]}
      />
    </div>
  );
}
