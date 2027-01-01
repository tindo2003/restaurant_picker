/**
 * Minimal authoritative restaurant metadata fetched from the local menu index
 * for on-demand Google Places hydration (`POST /api/places/hydrate` and shared
 * reconciliation helpers in `placesHydrator.ts`).
 */
export interface HydratableLocalRestaurant {
  restaurantKey: string;
  shardId: string;
  restaurantId: number;
  placeId: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  phone: string | null;
  website: string | null;
  cuisine: string | null;
}
