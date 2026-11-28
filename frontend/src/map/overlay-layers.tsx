import { Source, Layer } from "react-map-gl/maplibre";
import { emptyGeoJSON } from "@/map/overlay-data";

type Props = {
  styleReady: boolean;
  iconsReady: boolean;
  symbolReady: boolean;
  vehicleMarkerLayout: Record<string, unknown>;
  vehicleMarkerPaint: Record<string, unknown> | undefined;
  gbfsLayerVisible: boolean;
  trailVisible: boolean;
  showTrams: boolean;
  showBuses: boolean;
};

export function OverlayLayers({
  styleReady,
  iconsReady,
  symbolReady,
  vehicleMarkerLayout,
  vehicleMarkerPaint,
  gbfsLayerVisible,
  trailVisible,
  showTrams,
  showBuses,
}: Props) {
  return (
    <>
      {styleReady ? (
        <Layer
          id="focused-boarding-location"
          source="route-stops"
          type="circle"
          beforeId="route-stop-dot"
          filter={["==", ["get", "focused"], true]}
          paint={{
            "circle-radius": 10,
            "circle-color": "#2563eb",
            "circle-opacity": 0.2,
            "circle-stroke-color": "#2563eb",
            "circle-stroke-width": 2,
          }}
        />
      ) : null}

      {symbolReady && (
        <Source id="vehicles" type="geojson" data={emptyGeoJSON}>
          <Layer
            id="vehicle-markers"
            type="symbol"
            layout={vehicleMarkerLayout}
            paint={vehicleMarkerPaint}
            filter={["match", ["get", "vehicleType"], "tram", showTrams, "bus", showBuses, true]}
          />
        </Source>
      )}

      {iconsReady && (
        <Source id="gbfs-stations" type="geojson" data={emptyGeoJSON}>
          <Layer
            id="gbfs-station-markers"
            type="symbol"
            beforeId="route-stop-dot"
            layout={{
              "icon-image": ["get", "iconName"],
              "icon-allow-overlap": true,
              "icon-ignore-placement": true,
              "symbol-z-order": "source",
              "symbol-sort-key": ["get", "sortKey"],
              visibility: gbfsLayerVisible ? "visible" : "none",
            }}
          />
        </Source>
      )}

      <Source id="delta-move-lines" type="geojson" data={emptyGeoJSON}>
        <Layer
          id="delta-move-lines"
          type="line"
          beforeId="route-stop-dot"
          filter={["match", ["get", "vehicleType"], "tram", showTrams, "bus", showBuses, true]}
          paint={{
            "line-width": 5,
            "line-color": ["get", "color"],
            "line-opacity": 0.5,
          }}
          layout={{
            "line-join": "round",
            "line-cap": "round",
            visibility: trailVisible ? "visible" : "none",
          }}
        />
        <Layer
          id="delta-move-lines-arrow"
          type="symbol"
          beforeId="route-stop-dot"
          filter={["match", ["get", "vehicleType"], "tram", showTrams, "bus", showBuses, true]}
          layout={{
            "symbol-placement": "line",
            "symbol-avoid-edges": false,
            "symbol-spacing": 1,
            "icon-image": "arrow-head",
            "text-ignore-placement": true,
            "icon-size": 0.25,
            visibility: trailVisible ? "visible" : "none",
          }}
        />
      </Source>

      <Source id="current-following-route" type="geojson" data={emptyGeoJSON}>
        <Layer
          id="current-following-route"
          beforeId="route-stop-dot"
          type="line"
          paint={{
            "line-width": 5,
            "line-color": ["get", "color"],
            "line-opacity": 0.5,
          }}
          layout={{
            "line-join": "round",
            "line-cap": "round",
          }}
        />
        <Layer
          id="current-following-route-arrow"
          beforeId="route-stop-dot"
          type="symbol"
          layout={{
            "symbol-placement": "line",
            "symbol-spacing": 1,
            "icon-allow-overlap": true,
            "icon-image": "arrow-head",
            "icon-size": 0.25,
            visibility: "visible",
          }}
        />
      </Source>
    </>
  );
}
