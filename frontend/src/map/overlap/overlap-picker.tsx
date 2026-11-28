import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import type { LngLat, Map as MaplibreMap, MapLibreEvent } from "maplibre-gl";
import { MotionConfig, motion, useIsPresent } from "motion/react";
import { useT } from "@/i18n";
import { createVehicleIcon } from "@/utils/vehicle-icons";
import { createStationIcon } from "@/utils/gbfs-icons";
import { createStopArrowIcon } from "@/utils/stop-icons";
import type { OverlapItem } from "@/map/overlap/items";

/** Space on the ring for one item, in CSS pixels. */
const ITEM_SPACING = 64;
const MIN_RING_RADIUS = 46;
/** Distance from the ring to the edge of the disc. */
const DISC_PADDING = 30;

type Props = {
  map: MaplibreMap;
  lngLat: LngLat;
  items: readonly OverlapItem[];
  onSelect: (item: OverlapItem) => void;
  onClose: () => void;
};

function IconCanvas({ image, pixelRatio }: { image: ImageData; pixelRatio: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    ref.current?.getContext("2d")?.putImageData(image, 0, 0);
  }, [image]);
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      width={image.width}
      height={image.height}
      style={{ width: image.width / pixelRatio, height: image.height / pixelRatio }}
    />
  );
}

/** The map draws stop arrows at 0.4-1 of their size; this matches a closely zoomed map. */
const STOP_ARROW_SCALE = 0.8;

/**
 * Draws a stop like the map does: the stop arrow, rotated by its bearing relative to
 * the screen, or a dot if the bearing is unknown. A group of stops gets a ring.
 */
function StopGlyph({
  group,
  bearing,
  mapBearing,
  pixelRatio,
}: {
  group: boolean;
  bearing: number | null;
  mapBearing: number;
  pixelRatio: number;
}) {
  const arrow = useMemo(
    () => (bearing === null ? null : createStopArrowIcon(pixelRatio)),
    [bearing, pixelRatio],
  );
  if (arrow && bearing !== null) {
    const size = arrow.width / pixelRatio;
    return (
      <span
        className="flex items-center justify-center"
        style={{ width: size * STOP_ARROW_SCALE, height: size * STOP_ARROW_SCALE }}
      >
        <span
          className="block"
          style={{ transform: `rotate(${bearing - mapBearing}deg) scale(${STOP_ARROW_SCALE})` }}
        >
          <IconCanvas image={arrow} pixelRatio={pixelRatio} />
        </span>
      </span>
    );
  }
  return (
    <svg aria-hidden="true" width={24} height={24} viewBox="-12 -12 24 24">
      <circle r={group ? 8 : 6} fill="#000" stroke="#fff" strokeWidth={2.5} />
      {group && <circle r={3} fill="#fff" />}
    </svg>
  );
}

function ItemIcon({ item, mapBearing }: { item: OverlapItem; mapBearing: number }) {
  const pixelRatio = window.devicePixelRatio || 1;
  const image = useMemo(() => {
    if (item.kind === "vehicle") {
      const { routeId, qBearing, color } = item.icon;
      return createVehicleIcon(routeId, qBearing, color, pixelRatio);
    }
    if (item.kind === "gbfs-station") {
      return createStationIcon({ count: item.bikes, isRenting: item.isRenting }, pixelRatio);
    }
    return null;
  }, [item, pixelRatio]);

  if (image) return <IconCanvas image={image} pixelRatio={pixelRatio} />;
  return (
    item.kind === "stop" && (
      <span className="flex flex-col items-center gap-0.5">
        <StopGlyph
          group={item.group}
          bearing={item.bearing}
          mapBearing={mapBearing}
          pixelRatio={pixelRatio}
        />
        <span className="bg-surface-overlay text-on-surface max-w-28 truncate rounded px-1 text-[10px] leading-tight font-semibold">
          {item.name}
        </span>
      </span>
    )
  );
}

function itemLabel(item: OverlapItem, t: ReturnType<typeof useT>) {
  switch (item.kind) {
    case "vehicle":
      return t("map.overlap.vehicle", { route: item.icon.routeId });
    case "gbfs-station":
      return t("map.overlap.bikeStation", { count: item.bikes });
    case "stop":
      return item.group
        ? t("map.overlap.stopGroup", { name: item.name })
        : t("map.overlap.stop", { name: item.name });
  }
}

function isMultiTouch(event: unknown) {
  return (
    typeof TouchEvent !== "undefined" && event instanceof TouchEvent && event.touches.length > 1
  );
}

const ARROW_STEPS: Partial<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

/** Moves focus between the items with Tab and the arrow keys, and keeps it in the picker. */
function onDialogKeyDown(e: KeyboardEvent<HTMLDivElement>) {
  const step = e.key === "Tab" ? (e.shiftKey ? -1 : 1) : (ARROW_STEPS[e.key] ?? 0);
  if (step === 0) return;
  const buttons = [...e.currentTarget.querySelectorAll("button")];
  if (buttons.length === 0) return;
  e.preventDefault();
  const current = buttons.findIndex((button) => button === document.activeElement);
  const next = current === -1 ? 0 : (current + step + buttons.length) % buttons.length;
  buttons[next]!.focus();
}

/**
 * Shows the things under one tap on a ring around the tap point. The picker stays at
 * `lngLat` while the map moves or zooms, and closes when the user drags, rotates, or
 * tilts the map. A pinch zoom also pans with two fingers, so a two-finger pan does not
 * close the picker. `movestart` cannot tell user moves apart: for a wheel zoom, MapLibre
 * sets `originalEvent` only when it already knows the wheel type from an earlier wheel.
 */
export function OverlapPicker({ map, lngLat, items, onSelect, onClose }: Props) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const place = () => {
      const { x, y } = map.project(lngLat);
      if (root.current) root.current.style.transform = `translate(${x}px, ${y}px)`;
    };
    const onDragStart = (e: MapLibreEvent) => {
      if (!isMultiTouch(e.originalEvent)) onClose();
    };
    const onTurnStart = (e: MapLibreEvent) => {
      if (e.originalEvent) onClose();
    };
    place();
    map.on("move", place);
    map.on("dragstart", onDragStart);
    map.on("rotatestart", onTurnStart);
    map.on("pitchstart", onTurnStart);
    return () => {
      map.off("move", place);
      map.off("dragstart", onDragStart);
      map.off("rotatestart", onTurnStart);
      map.off("pitchstart", onTurnStart);
    };
  }, [map, lngLat, onClose]);

  // The empty part of the disc passes input to the map. The buttons forward the wheel,
  // so that the map zooms everywhere on the picker. The original event is cancelled
  // because the browser zooms the page on a trackpad pinch otherwise.
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      map.getCanvas().dispatchEvent(new WheelEvent(e.type, e));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
    };
  }, [map]);

  // Focus the first item, and give focus back when the picker goes away, unless the
  // user has moved focus somewhere else in the meantime.
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element?.querySelector("button")?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (active === null || active === document.body || element?.contains(active)) {
        previous?.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const isPresent = useIsPresent();
  const ringRadius = Math.max(MIN_RING_RADIUS, (items.length * ITEM_SPACING) / (2 * Math.PI));
  const discRadius = ringRadius + DISC_PADDING;
  const mapBearing = map.getBearing();
  const positions = items.map((_, i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / items.length;
    return { x: Math.cos(angle) * ringRadius, y: Math.sin(angle) * ringRadius };
  });

  return (
    <div ref={root} className="pointer-events-none absolute top-0 left-0 z-10 h-0 w-0">
      {/* "user" keeps the fade but drops the scale when the user prefers reduced motion. */}
      <MotionConfig reducedMotion="user">
        <motion.div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-label={t("map.overlap.label")}
          inert={!isPresent}
          onKeyDown={onDialogKeyDown}
          className="absolute"
          style={{
            left: -discRadius,
            top: -discRadius,
            width: discRadius * 2,
            height: discRadius * 2,
          }}
          initial={{ scale: 0.4, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.4, opacity: 0, transition: { duration: 0.12, ease: "easeIn" } }}
          transition={{ type: "spring", stiffness: 500, damping: 32 }}
        >
          <div className="absolute inset-0 rounded-full bg-gray-900/55 shadow-xl ring-1 ring-white/20 backdrop-blur-[2px]" />
          <svg
            aria-hidden="true"
            className="absolute inset-0"
            width={discRadius * 2}
            height={discRadius * 2}
            viewBox={`${-discRadius} ${-discRadius} ${discRadius * 2} ${discRadius * 2}`}
          >
            {positions.map(({ x, y }, i) => (
              <line
                key={items[i]!.key}
                x1={0}
                y1={0}
                x2={x}
                y2={y}
                stroke="white"
                strokeOpacity={0.35}
                strokeWidth={1.5}
              />
            ))}
            <circle r={3} fill="white" fillOpacity={0.7} />
          </svg>
          {items.map((item, i) => (
            <button
              key={item.key}
              type="button"
              aria-label={itemLabel(item, t)}
              title={itemLabel(item, t)}
              className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full p-1 transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
              style={{ left: discRadius + positions[i]!.x, top: discRadius + positions[i]!.y }}
              onClick={() => {
                onSelect(item);
              }}
            >
              <ItemIcon item={item} mapBearing={mapBearing} />
            </button>
          ))}
        </motion.div>
      </MotionConfig>
    </div>
  );
}
