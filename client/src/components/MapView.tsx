import L from 'leaflet';
import { useEffect, useRef } from 'react';
import type { EvidenceTier, VerifiedRestaurant } from '../../../shared/types';

interface MapViewProps {
  centerLat: number;
  centerLng: number;
  radiusMiles: number;
  restaurants: VerifiedRestaurant[];
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
}

const PIN_COLORS: Record<EvidenceTier, string> = {
  confirmed_menu: '#1E7A54',
  mentioned: '#C97316',
  similar_dish: '#326FA3',
  cuisine_only: '#7D766D',
};

function createPinIcon(tier: EvidenceTier, selected: boolean): L.DivIcon {
  const color = PIN_COLORS[tier];
  const size = selected ? 20 : 14;
  const border = selected ? '3px solid #1F1B16' : '2.5px solid #FFFFFF';
  return L.divIcon({
    className: 'dishmap-pin-wrapper',
    html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};border:${border};box-shadow:0 2px 6px rgba(0,0,0,0.28);transform:translate(-50%,-50%);"></div>`,
    iconSize: [size, size],
    iconAnchor: [0, 0],
  });
}

function createUserOriginIcon(): L.DivIcon {
  return L.divIcon({
    className: 'dishmap-origin-wrapper',
    html: `<div style="width:15px;height:15px;border-radius:50%;background:#BF4826;border:3px solid #FFFFFF;box-shadow:0 0 0 4px rgba(191,72,38,0.24);transform:translate(-50%,-50%);"></div>`,
    iconSize: [15, 15],
    iconAnchor: [0, 0],
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function MapView({
  centerLat,
  centerLng,
  radiusMiles,
  restaurants,
  selectedPlaceId,
  onSelectPlace,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const circleRef = useRef<L.Circle | null>(null);
  const originMarkerRef = useRef<L.Marker | null>(null);
  const markersRef = useRef<Map<string, L.Marker>>(new Map());

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [centerLat, centerLng],
      zoom: 12,
      zoomControl: true,
    });

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
      circleRef.current = null;
      originMarkerRef.current = null;
      markersRef.current.clear();
    };
  }, []);

  // Update origin marker + straight-line radius circle & fit bounds
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const radiusMeters = radiusMiles * 1609.344;

    if (circleRef.current) {
      circleRef.current.setLatLng([centerLat, centerLng]);
      circleRef.current.setRadius(radiusMeters);
    } else {
      circleRef.current = L.circle([centerLat, centerLng], {
        radius: radiusMeters,
        color: '#BF4826',
        weight: 1.5,
        dashArray: '6 5',
        fillColor: '#BF4826',
        fillOpacity: 0.06,
      }).addTo(map);
    }

    if (originMarkerRef.current) {
      originMarkerRef.current.setLatLng([centerLat, centerLng]);
    } else {
      originMarkerRef.current = L.marker([centerLat, centerLng], {
        icon: createUserOriginIcon(),
        zIndexOffset: 500,
      })
        .bindTooltip('Search center', { direction: 'top', offset: [0, -8] })
        .addTo(map);
    }

    const bounds = circleRef.current.getBounds();
    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [26, 26], maxZoom: 14 });
    }
  }, [centerLat, centerLng, radiusMiles]);

  // Sync restaurant pins
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // Clear old markers
    for (const marker of markersRef.current.values()) {
      marker.remove();
    }
    markersRef.current.clear();

    for (const r of restaurants) {
      const isSelected = r.placeId === selectedPlaceId;
      const marker = L.marker([r.lat, r.lng], {
        icon: createPinIcon(r.evidence.tier, isSelected),
        zIndexOffset: isSelected ? 400 : r.evidence.tier === 'confirmed_menu' ? 200 : 100,
      }).addTo(map);

      const dishLine = r.evidence.matchedItemName
        ? `<div style="margin-top:4px;font-weight:600;color:#175C40;">${escapeHtml(r.evidence.matchedItemName)}${r.evidence.price ? ` · ${escapeHtml(r.evidence.price)}` : ''}</div>`
        : '';

      marker.bindPopup(
        `<div style="min-width:170px;font-family:'Plus Jakarta Sans',sans-serif;">
          <div style="font-weight:700;font-size:13px;color:#1F1B16;">${escapeHtml(r.name)}</div>
          <div style="font-size:12px;color:#5C5349;margin-top:2px;">${r.distanceMiles.toFixed(1)} mi · ${r.rating ? `★ ${r.rating.toFixed(1)}` : 'No rating'}</div>
          ${dishLine}
        </div>`,
        { closeButton: false, offset: [0, -6] },
      );

      marker.on('click', () => {
        onSelectPlace(r.placeId);
      });

      markersRef.current.set(r.placeId, marker);
    }
  }, [restaurants, selectedPlaceId, onSelectPlace]);

  // Open popup when selected from card list
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedPlaceId) return;
    const marker = markersRef.current.get(selectedPlaceId);
    if (marker) {
      marker.openPopup();
    }
  }, [selectedPlaceId]);

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div
        ref={containerRef}
        id="bay-area-map"
        style={{ width: '100%', height: '100%' }}
        aria-label="Bay Area restaurant radius map"
      />
      <div className="map-legend" aria-label="Map pin legend">
        <span className="legend-item">
          <span className="legend-dot" style={{ background: '#1E7A54' }} />
          On menu
        </span>
        <span className="legend-item">
          <span className="legend-dot" style={{ background: '#C97316' }} />
          Mentioned
        </span>
        <span className="legend-item">
          <span className="legend-dot" style={{ background: '#326FA3' }} />
          Similar dish
        </span>
      </div>
    </div>
  );
}
