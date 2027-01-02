import L from 'leaflet';
import { useEffect, useRef } from 'react';
import {
  cleanCardText,
  cleanDishTitleAndPrice,
} from '../../../shared/cardFormat';
import type { EvidenceTier, VerifiedRestaurant } from '../../../shared/types';
import {
  bindMapResizeLifecycle,
  createMapSizingController,
  getOriginIconMetrics,
  getPinIconMetrics,
  isNonZeroSize,
  isValidBoundsTarget,
  MAX_MERCATOR_LATITUDE,
  type MapSizingController,
  type MobileView,
} from '../utils/mapSizing';

interface MapViewProps {
  centerLat: number;
  centerLng: number;
  locationLabel: string;
  radiusMiles: number;
  restaurants: VerifiedRestaurant[];
  selectedPlaceId: string | null;
  onSelectPlace: (placeId: string) => void;
  mobileView?: MobileView;
  isVisible?: boolean;
}

interface MarkerRecord {
  marker: L.Marker;
  tier: EvidenceTier;
  selected: boolean;
}

const PIN_COLORS: Record<EvidenceTier, string> = {
  confirmed_menu: '#197249',
  mentioned: '#FF4D1C',
  similar_dish: '#000000',
  cuisine_only: '#777777',
};

function getPinZIndexOffset(tier: EvidenceTier, selected: boolean): number {
  if (selected) return 400;
  return tier === 'confirmed_menu' ? 200 : 100;
}

function createPinIcon(tier: EvidenceTier, selected: boolean): L.DivIcon {
  const color = PIN_COLORS[tier];
  const metrics = getPinIconMetrics(selected);
  const border = selected ? '3px solid #FFD23F' : '2px solid #000000';
  return L.divIcon({
    className: 'dishmap-pin-wrapper',
    html: `<span class="dishmap-pin-dot" style="width:${metrics.dotSize}px;height:${metrics.dotSize}px;background:${color};border:${border};"></span>`,
    iconSize: metrics.iconSize,
    iconAnchor: metrics.iconAnchor,
    popupAnchor: metrics.popupAnchor,
  });
}

function createUserOriginIcon(): L.DivIcon {
  const metrics = getOriginIconMetrics();
  return L.divIcon({
    className: 'dishmap-origin-wrapper',
    html: '<span class="dishmap-origin-dot"></span>',
    iconSize: metrics.iconSize,
    iconAnchor: metrics.iconAnchor,
    popupAnchor: metrics.popupAnchor,
    tooltipAnchor: metrics.tooltipAnchor,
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
  mobileView,
  isVisible,
}: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const circleRef = useRef<L.Circle | null>(null);
  const originMarkerRef = useRef<L.Marker | null>(null);
  const markersRef = useRef<Map<string, MarkerRecord>>(new Map());
  const sizingControllerRef = useRef<MapSizingController | null>(null);

  const onSelectPlaceRef = useRef(onSelectPlace);
  onSelectPlaceRef.current = onSelectPlace;
  const selectedPlaceIdRef = useRef(selectedPlaceId);
  selectedPlaceIdRef.current = selectedPlaceId;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;

    const initialCenter: [number, number] =
      Number.isFinite(centerLat) &&
      Math.abs(centerLat) <= MAX_MERCATOR_LATITUDE &&
      Number.isFinite(centerLng) &&
      centerLng >= -180 &&
      centerLng <= 180
        ? [centerLat, centerLng]
        : [37.3382, -121.8863];

    const map = L.map(container, {
      center: initialCenter,
      zoom: 12,
      zoomControl: true,
    });

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    const sizingController = createMapSizingController({
      getContainerSize: () => {
        const el = containerRef.current;
        if (!el || isVisibleRef.current === false) {
          return { width: 0, height: 0 };
        }
        return { width: el.clientWidth, height: el.clientHeight };
      },
      onInvalidateSize: () => {
        map.invalidateSize({ animate: false });
      },
      onFitBounds: (target) => {
        if (!isValidBoundsTarget(target)) return;
        const radiusMeters = target.radiusMiles * 1609.344;
        const bounds = L.latLng(target.centerLat, target.centerLng).toBounds(
          radiusMeters * 2,
        );
        if (!bounds.isValid()) return;
        const sw = bounds.getSouthWest();
        const ne = bounds.getNorthEast();
        if (
          !Number.isFinite(sw.lat) ||
          !Number.isFinite(sw.lng) ||
          !Number.isFinite(ne.lat) ||
          !Number.isFinite(ne.lng)
        ) {
          return;
        }
        map.fitBounds(bounds, {
          padding: [24, 24],
          maxZoom: 14,
          animate: false,
        });
      },
    });

    const cleanupResizeLifecycle = bindMapResizeLifecycle(sizingController, {
      container,
    });

    mapRef.current = map;
    sizingControllerRef.current = sizingController;

    return () => {
      cleanupResizeLifecycle();
      sizingControllerRef.current = null;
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

    const target = { centerLat, centerLng, radiusMiles };
    if (!isValidBoundsTarget(target)) return;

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
        title: 'Search center',
        alt: 'Search center',
        zIndexOffset: 500,
      })
        .bindTooltip('Search center', { direction: 'top' })
        .addTo(map);
      originMarkerRef.current.getElement()?.setAttribute('aria-label', 'Search center');
    }

    sizingControllerRef.current?.setBoundsTarget(target);
  }, [centerLat, centerLng, radiusMiles]);

  useEffect(() => {
    sizingControllerRef.current?.scheduleSync();
  }, [mobileView, isVisible]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    for (const record of markersRef.current.values()) {
      record.marker.remove();
    }
    markersRef.current.clear();

    const currentSelected = selectedPlaceIdRef.current;
    for (const r of restaurants) {
      if (
        markersRef.current.has(r.placeId) ||
        !Number.isFinite(r.lat) ||
        !Number.isFinite(r.lng)
      ) {
        continue;
      }

      const isSelected = r.placeId === currentSelected;
      const matchedLabel = (
        r.evidence.tier === 'cuisine_only'
          ? r.cuisineLabel
          : r.evidence.matchedItemName || r.cuisineLabel
      ).trim();
      const markerLabel = matchedLabel ? `${r.name} — ${matchedLabel}` : r.name;
      const marker = L.marker([r.lat, r.lng], {
        icon: createPinIcon(r.evidence.tier, isSelected),
        title: markerLabel,
        alt: markerLabel,
        zIndexOffset: getPinZIndexOffset(r.evidence.tier, isSelected),
      }).addTo(map);
      marker.getElement()?.setAttribute('aria-label', markerLabel);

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
        { closeButton: false },
      );

      marker.on('click', () => {
        onSelectPlaceRef.current(r.placeId);
      });

      markersRef.current.set(r.placeId, {
        marker,
        tier: r.evidence.tier,
        selected: isSelected,
      });
    }
  }, [restaurants]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    for (const [placeId, record] of markersRef.current.entries()) {
      const isSelected = placeId === selectedPlaceId;
      if (record.selected !== isSelected) {
        record.marker.setIcon(createPinIcon(record.tier, isSelected));
        record.marker.setZIndexOffset(
          getPinZIndexOffset(record.tier, isSelected),
        );
        record.selected = isSelected;
      }
    }

    const container = containerRef.current;
    const containerVisible =
      isVisibleRef.current !== false &&
      container !== null &&
      isNonZeroSize({
        width: container.clientWidth,
        height: container.clientHeight,
      });

    if (!containerVisible) {
      map.closePopup();
      return;
    }

    if (!selectedPlaceId) {
      map.closePopup();
      return;
    }

    const record = markersRef.current.get(selectedPlaceId);
    if (record) {
      map.panTo(record.marker.getLatLng(), { animate: true });
      record.marker.openPopup();
    } else {
      map.closePopup();
    }
  }, [selectedPlaceId]);

  const shortLoc = locationLabel.split(',')[0]?.trim() || 'Bay Area';

  return (
    <>
      <div className="map-frame">
        <div
          ref={containerRef}
          id="bay-area-map"
          role="region"
          style={{ width: '100%', height: '100%' }}
          aria-label="Bay Area restaurant radius map"
        />
      </div>
      <div className="map-bar">
        <span>
          {shortLoc}, {radiusMiles} mi straight-line radius
        </span>
        <div className="map-legend-inline" role="group" aria-label="Map pin legend">
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#197249' }} aria-hidden="true" />
            On menu
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#FF4D1C' }} aria-hidden="true" />
            Mentioned
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: '#000000' }} aria-hidden="true" />
            Similar
          </span>
        </div>
      </div>
    </>
  );
}
