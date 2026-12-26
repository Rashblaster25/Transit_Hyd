import { Suspense, lazy, type CSSProperties } from "react";

export interface MapPlace {
  label: string;
  lat: number;
  lng: number;
}

export interface MapOverlay {
  id: string;
  data: {
    type: string;
    features: Array<{
      type: string;
      properties?: Record<string, unknown>;
      geometry: {
        type: string;
        coordinates: unknown;
      };
    }>;
  };
  layers?: unknown;
}

export interface MapViewerProps {
  places: MapPlace[];
  overlays?: MapOverlay[];
  marker?: (place: MapPlace, index: number, isSelected: boolean) => string;
  selectedIndex?: number | null;
  onSelectPlace?: (index: number | null) => void;
  onUnavailable?: () => void;
  className?: string;
  style?: CSSProperties;
}

const LeafletMapViewer = lazy(() => import("./MapViewerImpl"));

export function MapViewer(props: MapViewerProps) {
  return (
    <Suspense
      fallback={
        <div
          aria-label="Loading map"
          className={`${props.className ?? ""} flex items-center justify-center bg-[#dce8df] text-sm font-bold text-[#315846]`}
          style={props.style}
        >
          Loading map…
        </div>
      }
    >
      <LeafletMapViewer {...props} />
    </Suspense>
  );
}
