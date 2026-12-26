import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { MapOverlay, MapPlace, MapViewerProps } from "./MapViewer";

function lineCoordinates(overlay: MapOverlay): Array<{
  points: L.LatLngExpression[];
  kind: string;
  color: string;
  traced: boolean;
}> {
  const lines: Array<{
    points: L.LatLngExpression[];
    kind: string;
    color: string;
    traced: boolean;
  }> = [];

  for (const feature of overlay.data.features) {
    if (feature.geometry.type !== "LineString" || !Array.isArray(feature.geometry.coordinates)) {
      continue;
    }
    const points: L.LatLngExpression[] = [];
    for (const coordinate of feature.geometry.coordinates) {
      if (
        Array.isArray(coordinate) &&
        typeof coordinate[0] === "number" &&
        typeof coordinate[1] === "number"
      ) {
        points.push([coordinate[1], coordinate[0]]);
      }
    }
    if (points.length < 2) continue;
    lines.push({
      points,
      kind: typeof feature.properties?.kind === "string" ? feature.properties.kind : "bus",
      color: typeof feature.properties?.color === "string" ? feature.properties.color : "#0da678",
      traced: feature.properties?.traced === true,
    });
  }
  return lines;
}

export default function MapViewerImpl({
  places,
  overlays,
  marker,
  selectedIndex = null,
  onSelectPlace,
  onUnavailable,
  className,
  style,
}: MapViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const fittedSignatureRef = useRef("");
  const tileErrorsRef = useRef(0);

  const markerRef = useRef(marker);
  const onSelectRef = useRef(onSelectPlace);
  const onUnavailableRef = useRef(onUnavailable);
  markerRef.current = marker;
  onSelectRef.current = onSelectPlace;
  onUnavailableRef.current = onUnavailable;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;

    let map: L.Map;
    try {
      map = L.map(container, {
        attributionControl: true,
        doubleClickZoom: true,
        dragging: true,
        keyboard: true,
        scrollWheelZoom: false,
        touchZoom: true,
        zoomControl: true,
      });
      map.attributionControl.setPrefix(false);
      map.zoomControl.setPosition("bottomright");

      const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
        maxZoom: 19,
      });
      tiles.on("tileerror", () => {
        tileErrorsRef.current += 1;
        if (tileErrorsRef.current >= 12) onUnavailableRef.current?.();
      });
      tiles.addTo(map);

      layerRef.current = L.layerGroup().addTo(map);
      map.on("click", () => onSelectRef.current?.(null));
      mapRef.current = map;
    } catch {
      onUnavailableRef.current?.();
      return;
    }

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => map.invalidateSize())
        : null;
    resizeObserver?.observe(container);
    window.setTimeout(() => map.invalidateSize(), 0);

    return () => {
      resizeObserver?.disconnect();
      map.remove();
      mapRef.current = null;
      layerRef.current = null;
      fittedSignatureRef.current = "";
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layers = layerRef.current;
    if (!map || !layers) return;

    layers.clearLayers();

    for (const overlay of overlays ?? []) {
      for (const line of lineCoordinates(overlay)) {
        if (line.kind === "walk") {
          L.polyline(line.points, {
            color: "#5d6f64",
            dashArray: "1 8",
            lineCap: "round",
            lineJoin: "round",
            opacity: line.traced ? 1 : 0.5,
            weight: 3,
          }).addTo(layers);
        } else {
          L.polyline(line.points, {
            color: "#ffffff",
            lineCap: "round",
            lineJoin: "round",
            opacity: line.traced ? 0.9 : 0.45,
            weight: 7.5,
          }).addTo(layers);
          L.polyline(line.points, {
            color: line.color,
            lineCap: "round",
            lineJoin: "round",
            opacity: line.traced ? 1 : 0.45,
            weight: 4.5,
          }).addTo(layers);
        }
      }
    }

    places.forEach((place: MapPlace, index) => {
      const html =
        markerRef.current?.(place, index, selectedIndex === index) ??
        '<span style="display:block;width:13px;height:13px;border-radius:9999px;background:#fff;border:3px solid #06382a"></span>';
      const icon = L.divIcon({
        className: "hbn-map-marker",
        html,
        iconAnchor: [0, 0],
        iconSize: [0, 0],
      });
      const markerLayer = L.marker([place.lat, place.lng], {
        icon,
        keyboard: true,
        title: place.label,
      });
      markerLayer.on("click", (event) => {
        L.DomEvent.stopPropagation(event.originalEvent);
        onSelectRef.current?.(index);
      });
      markerLayer.addTo(layers);
    });

    const signature = places
      .map((place) => `${place.lat.toFixed(5)},${place.lng.toFixed(5)}`)
      .join(";");
    if (signature && signature !== fittedSignatureRef.current) {
      fittedSignatureRef.current = signature;
      if (places.length === 1) {
        const only = places[0];
        if (only) map.setView([only.lat, only.lng], 15);
      } else {
        const bounds = L.latLngBounds(places.map((place) => [place.lat, place.lng]));
        map.fitBounds(bounds, { maxZoom: 16, padding: [30, 30] });
      }
    }
  }, [places, overlays, selectedIndex]);

  return (
    <div
      ref={containerRef}
      role="application"
      aria-label="Route map"
      className={className}
      style={style}
    />
  );
}
