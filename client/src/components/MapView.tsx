import L from 'leaflet';
import { useEffect, useRef } from 'react';
import {
  cleanCardText,
  cleanDishTitleAndPrice,
} from '../../../shared/cardFormat';
import type { EvidenceTier, VerifiedRestaurant } from '../../../shared/types';

interface MapViewProps {
  centerLat: number;
  centerLng: number;
  locationLabel: string;
  radiusMiles: number;
  restaurants: VerifiedRestaurant[];
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
}

const PIN_COLORS: Record<EvidenceTier, string> = {
  confirmed_menu: '#197249',
  mentioned: '#FF4D1C',
  similar_dish: '#000000',
  cuisine_only: '#777777',
};

function createPinIcon(tier: EvidenceTier, selected: boolean): L.DivIcon {
  const color = PIN_COLORS[tier];
  const size = selected ? 20 : 14;
  const border = selected ? '3px solid #FFD23F' : '2px solid #000000';
  return L.divIcon({
    className: 'dishmap-pin-wrapper',
    html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};border:${border};box-shadow:0 2px 0 rgba(0,0,0,0.65);transform:translate(-50%,-50%);"></div>`,
    iconSize: [size, size],
    iconAnchor: [0, 0],
  });
}

function createUserOriginIcon(): L.DivIcon {
  return L.divIcon({
    className: 'dishmap-origin-wrapper',
    html: `<div style="width:15px;height:15px;border-radius:50%;background:#000000;border:3px solid #FFD23F;box-shadow:0 0 0 2px #000000;transform:translate(-50%,-50%);"></div>`,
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
  locationLabel,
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
        color: '#FF4D1C',
        weight: 2.5,
        dashArray: '7 5',
        fillColor: '#FF4D1C',
        fillOpacity: 0.08,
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
      map.fitBounds(bounds, { padding: [24, 24], maxZoom: 14 });
    }
  }, [centerLat, centerLng, radiusMiles]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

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

      const primaryDish = r.matchedDishes?.[0];
      const rawDishName = primaryDish?.name || r.evidence.matchedItemName;
      const rawDishPrice = primaryDish?.price ?? r.evidence.price;
      const cleanedDish = rawDishName
        ? cleanDishTitleAndPrice(rawDishName, rawDishPrice)
        : { title: '', price: null };
      const cleanedRestaurantName = cleanCardText(r.name) || r.name;

      const dishLine = cleanedDish.title
        ? `<div style="margin-bottom:4px;padding:3px 6px;background:#FFD23F;border:1.5px solid #000;font-weight:800;font-size:12px;color:#000;">${escapeHtml(cleanedDish.title)}${cleanedDish.price ? ` (${escapeHtml(cleanedDish.price)})` : ''}</div>`
        : '';

      marker.bindPopup(
        `<div style="min-width:175px;font-family:'Helvetica Neue',Arial,sans-serif;">
          ${dishLine}
          <div style="font-weight:800;font-size:13px;color:#000;">${escapeHtml(cleanedRestaurantName)}</div>
          <div style="font-size:12px;color:#4A4A4A;margin-top:2px;">${r.distanceMiles.toFixed(1)} mi ${r.rating ? `(${r.rating.toFixed(1)} stars)` : ''}</div>
        </div>`,
        { closeButton: false, offset: [0, -6] },
      );

      marker.on('click', () => {
        onSelectPlace(r.placeId);
      });

      markersRef.current.set(r.placeId, marker);
    }

    if (selectedPlaceId) {
      const selectedMarker = markersRef.current.get(selectedPlaceId);
      if (selectedMarker) {
        selectedMarker.openPopup();
      }
    }
  }, [restaurants, selectedPlaceId, onSelectPlace]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedPlaceId) return;
    const marker = markersRef.current.get(selectedPlaceId);
    if (marker) {
      marker.openPopup();
    }
  }, [selectedPlaceId]);

  const shortLoc = locationLabel.split(',')[0]?.trim() || 'Bay Area';

  return (
    <>
      <div className="map-frame">
        <div
          ref={containerRef}
          id="bay-area-map"
          style={{ width: '100%', height: '100%' }}
          aria-label="Bay Area restaurant radius map"
        />
      </div>
      <div className="map-bar">
        <span>
          {shortLoc}, {radiusMiles} mi straight-line radius
        </span>
        <div className="map-legend-inline" aria-label="Map pin legend">
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#197249' }} />
            On menu
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#FF4D1C' }} />
            Mentioned
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#000000' }} />
            Similar
          </span>
        </div>
      </div>
    </>
  );
}
