import MapGL, {
  NavigationControl,
  GeolocateControl,
  type MapRef,
  type MapLayerMouseEvent,
} from "react-map-gl/maplibre";
import { useRef, useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence } from "motion/react";
import type {
  LngLat,
  MapSourceDataEvent,
  MapStyleDataEvent,
  RequestTransformFunction,
  StyleSpecification,
} from "maplibre-gl";
import { useStore } from "@/store";
import { type MapStyleId, useSetting } from "@/settings";
import { useGeolocationPermission } from "@/hooks/use-geolocation-permission";
import { themeStore } from "@/hooks/use-theme";
import "maplibre-gl/dist/maplibre-gl.css";
import { calculateLatOffset } from "@/utils/map";
import { ensureStationIcons, type StationIconDescriptor } from "@/utils/gbfs-icons";
import { useIconFontReady } from "@/utils/icon-font";
import { useFeatureFlag } from "@/feature-flags-store";
import { useSelectedStopTripIds } from "@/hooks/use-selected-stop-trips";
import { useAnimatedVehicleSource, useVehicleMotion } from "@/hooks/use-animated-vehicle-source";
import { useFollowVehicle } from "@/hooks/use-follow-vehicle";
import { buildVehiclesGeoJson, buildVehicleMoves } from "@/map/vehicle-data";
import {
  buildDeltaMoveFeatures,
  buildFollowingRouteFeatures,
  buildGbfsStationsGeoJson,
  useRafSetData,
} from "@/map/overlay-data";
import { useRouteStopFeatures } from "@/map/use-route-stop-features";
import { useMapStyleImages, useVehicleIcons } from "@/map/use-map-icons";
import { useMapHover } from "@/map/use-map-hover";
import { OverlayLayers } from "@/map/overlay-layers";
import { useVehicleRenderer } from "@/map/use-vehicle-renderer";
import { collectOverlapItems, selectOverlapItem, type OverlapItem } from "@/map/overlap/items";
import { OverlapPicker } from "@/map/overlap/overlap-picker";

/** Layers that draw one stop. A click on them selects that stop. */
const STOP_MARKER_LAYER_IDS = ["route-stop-dot", "route-stop-arrow"];
const INTERACTIVE_LAYERS = [
  "route-stops-label",
  "route-station-label",
  ...STOP_MARKER_LAYER_IDS,
  "focused-boarding-location",
  "gbfs-station-markers",
];
const SYMBOL_INTERACTIVE_LAYERS = [...INTERACTIVE_LAYERS, "vehicle-markers"];

/** Extra hit distance around markers for the overlap picker, in CSS pixels. */
const TOUCH_HIT_PADDING = 8;
const MOUSE_HIT_PADDING = 2;

/** Zoom at and above which all stops are shown (not just active ones). */
const ALL_STOPS_MIN_ZOOM = 15;

/**
 * Fraction of the viewport the bottom sheet covers at its default expanded height
 * (40dvh). Reserving it as bottom padding lifts fitted points clear of the sheet.
 */
const SHEET_VIEWPORT_FRACTION = 0.42;

const styleLoaders: Record<MapStyleId, () => Promise<StyleSpecification>> = {
  "3d": async () => (await import("@/data/maps/style/3d.json")).default as StyleSpecification,
  "3d.dark": async () =>
    (await import("@/data/maps/style/3d.dark.json")).default as StyleSpecification,
  flat: async () => (await import("@/data/maps/style/flat.json")).default as StyleSpecification,
  satellite: async () =>
    (await import("@/data/maps/style/satellite.json")).default as StyleSpecification,
};

const OPENFREEMAP_ORIGIN = "https://tiles.openfreemap.org/";
const OPENFREEMAP_MIRROR = "https://ofm-maps.allypost.net/";

/**
 * The OpenFreeMap TileJSON contains absolute tile URLs on its own host.
 * Send these requests to the CDN mirror, so the browser never contacts the upstream host.
 */
const transformRequest: RequestTransformFunction = (url) =>
  url.startsWith(OPENFREEMAP_ORIGIN)
    ? { url: OPENFREEMAP_MIRROR + url.slice(OPENFREEMAP_ORIGIN.length) }
    : undefined;

export function MapContainer() {
  const mapRef = useRef<MapRef>(null);
  const [iconsReady, setIconsReady] = useState(false);
  const [styleReady, setStyleReady] = useState(false);
  const iconFontReady = useIconFontReady();
  const canDrawIcons = iconsReady && iconFontReady;
  const resolvedMapStyleId = themeStore((s) => s.resolvedMapStyleId);
  const [loadedStyle, setLoadedStyle] = useState<{
    id: MapStyleId;
    style: StyleSpecification;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void styleLoaders[resolvedMapStyleId]().then((style) => {
      if (!cancelled) setLoadedStyle({ id: resolvedMapStyleId, style });
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedMapStyleId]);

  useEffect(() => {
    setStyleReady(false);
    setIconsReady(false);
  }, [resolvedMapStyleId]);

  const mapStyle = loadedStyle && loadedStyle.id === resolvedMapStyleId ? loadedStyle.style : null;
  const vehicles = useStore((s) => s.vehicles);
  const selection = useStore((s) => s.selection);
  const vehicleSelection = useStore((s) => s.vehicleSelection);
  const stopSelection = useStore((s) => s.stopSelection);
  const vehicleMoveIntervals = useStore((s) => s.vehicleMoveIntervals);
  const deltaMoveLines = useStore((s) => s.deltaMoveLines);
  const displayedStops = useStore((s) => s.displayedStops);
  const stopsGroupedAll = useStore((s) => s.stopsGroupedAll);
  const activeStopIds = useStore((s) => s.activeStopIds);
  const simpleStops = useStore((s) => s.simpleStops);
  const stopBoardFlag = useFeatureFlag("stop_departures");
  const [useSymbols, setUseSymbols] = useState(
    () => new URLSearchParams(window.location.search).get("vehicleRenderer") === "symbol",
  );
  const onCanvasFailure = useCallback(() => {
    setUseSymbols(true);
  }, []);
  const [zoom, setZoom] = useState(12);
  const vehicleMotion = useVehicleMotion(zoom);
  const showAllStops =
    stopBoardFlag && selection === null && zoom >= ALL_STOPS_MIN_ZOOM && stopsGroupedAll.length > 0;
  const baseStops = showAllStops ? stopsGroupedAll : displayedStops;
  const maxBounds = useStore((s) => s.maxBounds);
  const geolocPermission = useGeolocationPermission();
  const searchMatchedVehicleIds = useStore((s) => s.searchMatchedVehicleMapIds);
  const searchMatchedStopIds = useStore((s) => s.searchMatchedStopIds);
  const searchActive = searchMatchedVehicleIds !== null || searchMatchedStopIds !== null;

  const gbfsStations = useStore((s) => s.gbfsStations);
  const showGbfsStations = useSetting("showGbfsStations");
  const showBuses = useSetting("showBuses");
  const showTrams = useSetting("showTrams");

  const flyToTarget = useStore((s) => s.flyToTarget);
  const fitBoundsTarget = useStore((s) => s.fitBoundsTarget);

  const selectedVehicleId = selection?.type === "vehicle" ? selection.id : null;
  const focusedStopId = stopBoardFlag ? (stopSelection?.focusedStopId ?? null) : null;
  const selectedStopTripIds = useSelectedStopTripIds();
  const selectedGbfsStationId = selection?.type === "gbfs-station" ? selection.id : null;
  const gbfsLayerVisible =
    showGbfsStations && (selection === null || selection.type === "gbfs-station");
  const vehiclesLayerVisible = selection?.type !== "gbfs-station";
  const followingRoute = vehicleSelection?.route ?? null;

  const selectedVehicle =
    selectedVehicleId !== null ? (vehicles.get(`vehicle-${selectedVehicleId}`) ?? null) : null;
  const nextStopId = selectedVehicle?.nextStopId ?? null;

  const handleMapData = useCallback((e: MapStyleDataEvent | MapSourceDataEvent) => {
    if (e.dataType === "style") {
      setStyleReady(true);
      setIconsReady(true);
      if (!useStore.getState().mapReady) {
        useStore.setState({ mapReady: true });
      }
      return;
    }
    if (
      e.dataType === "source" &&
      e.sourceId === "openmaptiles" &&
      e.sourceDataType === "content" &&
      !useStore.getState().mapReady
    ) {
      useStore.setState({ mapReady: true });
    }
  }, []);

  useMapStyleImages(mapRef, styleReady);

  useEffect(() => {
    if (!styleReady) return;
    const z = mapRef.current?.getZoom();
    if (z !== undefined) setZoom(z);
  }, [styleReady]);

  const onDragStart = useCallback(() => {
    useStore.getState().setFollowEnabled(false);
  }, []);

  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map) return;
    map.setMaxBounds(maxBounds);
  }, [maxBounds]);

  useEffect(() => {
    if (!flyToTarget) return;
    const offset = calculateLatOffset(mapRef.current?.getMap());
    mapRef.current?.flyTo({
      center: [flyToTarget.longitude, flyToTarget.latitude - offset],
      duration: 1000,
    });
    useStore.setState({ flyToTarget: null });
  }, [flyToTarget]);

  useEffect(() => {
    if (!fitBoundsTarget) return;
    mapRef.current?.fitBounds(fitBoundsTarget, {
      duration: 1000,
      maxZoom: 16,
      padding: {
        top: 80,
        bottom: window.innerHeight * SHEET_VIEWPORT_FRACTION,
        left: 32,
        right: 32,
      },
    });
    useStore.setState({ fitBoundsTarget: null });
  }, [fitBoundsTarget]);

  const symbolReady = canDrawIcons && useSymbols;
  useVehicleIcons(mapRef, vehicles, symbolReady);
  const vehiclesGeoJson = useMemo(
    () =>
      buildVehiclesGeoJson(
        vehicles,
        selectedVehicleId,
        selectedStopTripIds,
        searchMatchedVehicleIds,
      ),
    [vehicles, selectedVehicleId, selectedStopTripIds, searchMatchedVehicleIds],
  );
  const vehicleMoves = useMemo(
    () => buildVehicleMoves(vehicles, vehicleMoveIntervals),
    [vehicles, vehicleMoveIntervals],
  );
  const { getTrack: getVehicleTrack, snapshot: vehicleTracks } = useAnimatedVehicleSource(
    mapRef,
    "vehicles",
    vehiclesGeoJson,
    vehicleMoves,
    iconsReady,
    vehicleMotion,
    useSymbols,
  );
  const { pick: pickOverlayVehicle, pickAll: pickOverlayVehicles } = useVehicleRenderer({
    mapRef,
    enabled: Boolean(canDrawIcons && mapStyle && !useSymbols),
    vehicles: vehicleTracks,
    visible: vehiclesLayerVisible,
    showTrams,
    showBuses,
    searchActive,
    onFailure: onCanvasFailure,
  });

  const [overlap, setOverlap] = useState<{
    /** Gives each opened picker its own exit animation. */
    id: number;
    lngLat: LngLat;
    items: OverlapItem[];
  } | null>(null);
  const nextOverlapId = useRef(0);
  // A selection from somewhere else, such as search, makes the picker stale.
  useEffect(() => {
    setOverlap(null);
  }, [selection]);
  const closeOverlap = useCallback(() => {
    setOverlap(null);
  }, []);
  const selectFromOverlap = useCallback(
    (item: OverlapItem) => {
      setOverlap(null);
      selectOverlapItem(item, stopBoardFlag);
    },
    [stopBoardFlag],
  );

  const interactiveLayers = useSymbols ? SYMBOL_INTERACTIVE_LAYERS : INTERACTIVE_LAYERS;

  const handleClick = useCallback(
    (e: MapLayerMouseEvent) => {
      if (overlap) {
        setOverlap(null);
        return;
      }
      const padding = window.matchMedia("(pointer: coarse)").matches
        ? TOUCH_HIT_PADDING
        : MOUSE_HIT_PADDING;
      const items = collectOverlapItems(
        e.target,
        e.point,
        padding,
        interactiveLayers,
        pickOverlayVehicles(e.point, padding),
      );
      const [only] = items;
      if (items.length > 1) {
        setOverlap({ id: nextOverlapId.current++, lngLat: e.lngLat, items });
        const state = useStore.getState();
        // A followed vehicle would pull the map away from the picker.
        state.setFollowEnabled(false);
        // With a sheet open, center the picker in the map area above the sheet.
        const sheetHeight = state.selection ? window.innerHeight * SHEET_VIEWPORT_FRACTION : 0;
        e.target.easeTo({ center: e.lngLat, offset: [0, -sheetHeight / 2], duration: 300 });
      } else if (only) {
        selectOverlapItem(only, stopBoardFlag);
      } else {
        useStore.getState().clearSelection();
      }
    },
    [overlap, interactiveLayers, pickOverlayVehicles, stopBoardFlag],
  );

  useMapHover(mapRef, Boolean(mapStyle && styleReady), interactiveLayers, pickOverlayVehicle);
  useFollowVehicle(
    mapRef,
    vehicleSelection?.followEnabled ? selectedVehicleId : null,
    getVehicleTrack,
  );

  const deltaMoveFeatures = useMemo(() => buildDeltaMoveFeatures(deltaMoveLines), [deltaMoveLines]);
  useRafSetData(mapRef, "delta-move-lines", deltaMoveFeatures, styleReady);
  const trailVisible = vehicleMotion === "trail" && !searchActive && vehiclesLayerVisible;

  const routeStopsFeatures = useRouteStopFeatures({
    searchMatchedStopIds,
    baseStops,
    simpleStops,
    activeStopIds,
    showAllStops,
    nextStopId,
    selection,
    stopBoardFlag,
    focusedStopId,
  });
  useRafSetData(mapRef, "route-stops", routeStopsFeatures, styleReady);

  const followingRouteFeatures = useMemo(
    () => buildFollowingRouteFeatures(followingRoute),
    [followingRoute],
  );
  useRafSetData(mapRef, "current-following-route", followingRouteFeatures, styleReady);

  const gbfsStationsFeatures = useMemo(
    () => buildGbfsStationsGeoJson(gbfsStations, selectedGbfsStationId),
    [gbfsStations, selectedGbfsStationId],
  );
  useRafSetData(mapRef, "gbfs-stations", gbfsStationsFeatures, canDrawIcons);

  const stationIconsToEnsure = useMemo<StationIconDescriptor[]>(() => {
    const unique = new Map<string, StationIconDescriptor>();
    for (const s of gbfsStations.values()) {
      const count = s.numBikesAvailable ?? 0;
      const key = `${count}|${s.isRenting}`;
      if (!unique.has(key)) {
        unique.set(key, { count, isRenting: s.isRenting });
      }
    }
    return [...unique.values()];
  }, [gbfsStations]);

  useEffect(() => {
    if (!canDrawIcons) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    ensureStationIcons(map, stationIconsToEnsure);
  }, [canDrawIcons, stationIconsToEnsure]);

  const isFollowingSomething = selection !== null;

  useEffect(() => {
    // The map is created asynchronously, so this can run before the style has
    // finished applying; setLayoutProperty throws in that window.
    if (!styleReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    map.setLayoutProperty("route-stops-label", "text-allow-overlap", isFollowingSomething);
    map.setLayoutProperty("route-stops-label", "text-ignore-placement", isFollowingSomething);
    map.setLayoutProperty("route-station-label", "text-allow-overlap", isFollowingSomething);
    map.setLayoutProperty("route-station-label", "text-ignore-placement", isFollowingSomething);
  }, [isFollowingSomething, styleReady]);

  const vehicleMarkerLayout: Record<string, unknown> = useMemo(
    () => ({
      "icon-image": ["get", "iconName"],
      "symbol-z-order": "source",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "symbol-sort-key": ["get", "sortKey"],
      visibility: vehiclesLayerVisible ? "visible" : "none",
    }),
    [vehiclesLayerVisible],
  );

  const vehicleMarkerPaint: Record<string, unknown> | undefined = useMemo(
    () =>
      searchActive
        ? undefined
        : {
            "icon-opacity": ["case", ["==", ["get", "followingState"], 2], 0.1, 1],
          },
    [searchActive],
  );

  return (
    <div className="relative h-full w-full">
      {mapStyle && (
        <MapGL
          key={resolvedMapStyleId}
          ref={mapRef}
          mapStyle={mapStyle}
          transformRequest={transformRequest}
          // Each vehicle update places the symbols again. A fade makes the map
          // draw every frame while it runs, so the map draws almost all the time.
          fadeDuration={0}
          initialViewState={{
            longitude: 16,
            latitude: 45.8,
            zoom: 12,
          }}
          hash
          // @ts-expect-error antialias exists in maplibre-gl but not in mapbox-gl types
          antialias
          interactiveLayerIds={interactiveLayers}
          onClick={handleClick}
          onData={handleMapData}
          onDragStart={onDragStart}
          onZoomEnd={(e) => {
            setZoom(e.viewState.zoom);
          }}
          className="h-full w-full"
        >
          {/* @ts-expect-error visualizeZoom exists in maplibre-gl but not in mapbox-gl types */}
          <NavigationControl visualizeZoom visualizePitch />

          <GeolocateControl
            key={
              geolocPermission === "granted"
                ? "geo-granted"
                : geolocPermission === "denied"
                  ? "geo-denied"
                  : "geo-other"
            }
            positionOptions={{ enableHighAccuracy: true }}
            trackUserLocation
            showAccuracyCircle
            showUserLocation
          />

          <OverlayLayers
            styleReady={styleReady}
            iconsReady={canDrawIcons}
            symbolReady={symbolReady}
            vehicleMarkerLayout={vehicleMarkerLayout}
            vehicleMarkerPaint={vehicleMarkerPaint}
            gbfsLayerVisible={gbfsLayerVisible}
            trailVisible={trailVisible}
            showTrams={showTrams}
            showBuses={showBuses}
          />
        </MapGL>
      )}
      <AnimatePresence>
        {mapStyle && overlap && mapRef.current && (
          <OverlapPicker
            key={overlap.id}
            map={mapRef.current.getMap()}
            lngLat={overlap.lngLat}
            items={overlap.items}
            onSelect={selectFromOverlap}
            onClose={closeOverlap}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
