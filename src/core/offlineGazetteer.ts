/**
 * @file offlineGazetteer.ts
 * @description Compact offline-first world city gazetteer for reverse-geocoding
 * GPS photo coordinates completely locally (zero external API or map tile calls).
 */

export interface CityEntry {
  name: string;
  country: string;
  lat: number;
  lon: number;
}

export const OFFLINE_CITIES: CityEntry[] = [
  // Nepal & Himalayas
  { name: 'Kathmandu', country: 'NP', lat: 27.7172, lon: 85.324 },
  { name: 'Pokhara', country: 'NP', lat: 28.2096, lon: 83.9856 },
  { name: 'Lalitpur', country: 'NP', lat: 27.6588, lon: 85.3247 },
  { name: 'Bhaktapur', country: 'NP', lat: 27.671, lon: 85.4298 },
  { name: 'Biratnagar', country: 'NP', lat: 26.4525, lon: 87.2718 },
  { name: 'Chitwan', country: 'NP', lat: 27.5291, lon: 84.3542 },
  { name: 'Lumbini', country: 'NP', lat: 27.4698, lon: 83.2757 },
  { name: 'Butwal', country: 'NP', lat: 27.7006, lon: 83.4483 },
  { name: 'Dharan', country: 'NP', lat: 26.8065, lon: 87.2846 },
  { name: 'Mustang', country: 'NP', lat: 28.9985, lon: 83.8473 },
  { name: 'Namche Bazaar', country: 'NP', lat: 27.8069, lon: 86.714 },
  { name: 'Janakpur', country: 'NP', lat: 26.7288, lon: 85.926 },
  { name: 'Thimphu', country: 'BT', lat: 27.4728, lon: 89.639 },
  { name: 'Lhasa', country: 'CN', lat: 29.6525, lon: 91.1721 },
  // South Asia
  { name: 'New Delhi', country: 'IN', lat: 28.6139, lon: 77.209 },
  { name: 'Mumbai', country: 'IN', lat: 19.076, lon: 72.8777 },
  { name: 'Bengaluru', country: 'IN', lat: 12.9716, lon: 77.5946 },
  { name: 'Kolkata', country: 'IN', lat: 22.5726, lon: 88.3639 },
  { name: 'Chennai', country: 'IN', lat: 13.0827, lon: 80.2707 },
  { name: 'Hyderabad', country: 'IN', lat: 17.385, lon: 78.4867 },
  { name: 'Jaipur', country: 'IN', lat: 26.9124, lon: 75.7873 },
  { name: 'Goa', country: 'IN', lat: 15.2993, lon: 74.124 },
  { name: 'Darjeeling', country: 'IN', lat: 27.036, lon: 88.2627 },
  { name: 'Dhaka', country: 'BD', lat: 23.8103, lon: 90.4125 },
  { name: 'Colombo', country: 'LK', lat: 6.9271, lon: 79.8612 },
  { name: 'Karachi', country: 'PK', lat: 24.8607, lon: 67.0011 },
  { name: 'Lahore', country: 'PK', lat: 31.5204, lon: 74.3587 },
  // East & Southeast Asia
  { name: 'Tokyo', country: 'JP', lat: 35.6762, lon: 139.6503 },
  { name: 'Kyoto', country: 'JP', lat: 35.0116, lon: 135.7681 },
  { name: 'Osaka', country: 'JP', lat: 34.6937, lon: 135.5023 },
  { name: 'Seoul', country: 'KR', lat: 37.5665, lon: 126.978 },
  { name: 'Taipei', country: 'TW', lat: 25.033, lon: 121.5654 },
  { name: 'Hong Kong', country: 'HK', lat: 22.3193, lon: 114.1694 },
  { name: 'Shanghai', country: 'CN', lat: 31.2304, lon: 121.4737 },
  { name: 'Beijing', country: 'CN', lat: 39.9042, lon: 116.4074 },
  { name: 'Shenzhen', country: 'CN', lat: 22.5431, lon: 114.0579 },
  { name: 'Singapore', country: 'SG', lat: 1.3521, lon: 103.8198 },
  { name: 'Bangkok', country: 'TH', lat: 13.7563, lon: 100.5018 },
  { name: 'Chiang Mai', country: 'TH', lat: 18.7883, lon: 98.9853 },
  { name: 'Kuala Lumpur', country: 'MY', lat: 3.139, lon: 101.6869 },
  { name: 'Jakarta', country: 'ID', lat: -6.2088, lon: 106.8456 },
  { name: 'Bali', country: 'ID', lat: -8.3405, lon: 115.092 },
  { name: 'Hanoi', country: 'VN', lat: 21.0285, lon: 105.8542 },
  { name: 'Ho Chi Minh City', country: 'VN', lat: 10.8231, lon: 106.6297 },
  { name: 'Manila', country: 'PH', lat: 14.5995, lon: 120.9842 },
  // Middle East
  { name: 'Dubai', country: 'AE', lat: 25.2048, lon: 55.2708 },
  { name: 'Abu Dhabi', country: 'AE', lat: 24.4539, lon: 54.3773 },
  { name: 'Doha', country: 'QA', lat: 25.2854, lon: 51.531 },
  { name: 'Istanbul', country: 'TR', lat: 41.0082, lon: 28.9784 },
  // Europe
  { name: 'London', country: 'GB', lat: 51.5072, lon: -0.1276 },
  { name: 'Paris', country: 'FR', lat: 48.8566, lon: 2.3522 },
  { name: 'Berlin', country: 'DE', lat: 52.52, lon: 13.405 },
  { name: 'Munich', country: 'DE', lat: 48.1351, lon: 11.582 },
  { name: 'Amsterdam', country: 'NL', lat: 52.3676, lon: 4.9041 },
  { name: 'Zurich', country: 'CH', lat: 47.3769, lon: 8.5417 },
  { name: 'Geneva', country: 'CH', lat: 46.2044, lon: 6.1432 },
  { name: 'Vienna', country: 'AT', lat: 48.2082, lon: 16.3738 },
  { name: 'Rome', country: 'IT', lat: 41.9028, lon: 12.4964 },
  { name: 'Milan', country: 'IT', lat: 45.4642, lon: 9.19 },
  { name: 'Barcelona', country: 'ES', lat: 41.3874, lon: 2.1686 },
  { name: 'Madrid', country: 'ES', lat: 40.4168, lon: -3.7038 },
  { name: 'Lisbon', country: 'PT', lat: 38.7223, lon: -9.1393 },
  { name: 'Prague', country: 'CZ', lat: 50.0755, lon: 14.4378 },
  { name: 'Stockholm', country: 'SE', lat: 59.3293, lon: 18.0686 },
  { name: 'Oslo', country: 'NO', lat: 59.9139, lon: 10.7522 },
  { name: 'Copenhagen', country: 'DK', lat: 55.6761, lon: 12.5683 },
  { name: 'Helsinki', country: 'FI', lat: 60.1699, lon: 24.9384 },
  { name: 'Dublin', country: 'IE', lat: 53.3498, lon: -6.2603 },
  { name: 'Athens', country: 'GR', lat: 37.9838, lon: 23.7275 },
  { name: 'Reykjavik', country: 'IS', lat: 64.1466, lon: -21.9426 },
  // North America
  { name: 'New York', country: 'US', lat: 40.7128, lon: -74.006 },
  { name: 'San Francisco', country: 'US', lat: 37.7749, lon: -122.4194 },
  { name: 'Los Angeles', country: 'US', lat: 34.0522, lon: -118.2437 },
  { name: 'Seattle', country: 'US', lat: 47.6062, lon: -122.3321 },
  { name: 'Chicago', country: 'US', lat: 41.8781, lon: -87.6298 },
  { name: 'Austin', country: 'US', lat: 30.2672, lon: -97.7431 },
  { name: 'Boston', country: 'US', lat: 42.3601, lon: -71.0589 },
  { name: 'Miami', country: 'US', lat: 25.7617, lon: -80.1918 },
  { name: 'Denver', country: 'US', lat: 39.7392, lon: -104.9903 },
  { name: 'Honolulu', country: 'US', lat: 21.3069, lon: -157.8583 },
  { name: 'Toronto', country: 'CA', lat: 43.6532, lon: -79.3832 },
  { name: 'Vancouver', country: 'CA', lat: 49.2827, lon: -123.1207 },
  { name: 'Montreal', country: 'CA', lat: 45.5017, lon: -73.5673 },
  { name: 'Mexico City', country: 'MX', lat: 19.4326, lon: -99.1332 },
  // South America
  { name: 'São Paulo', country: 'BR', lat: -23.5505, lon: -46.6333 },
  { name: 'Rio de Janeiro', country: 'BR', lat: -22.9068, lon: -43.1729 },
  { name: 'Buenos Aires', country: 'AR', lat: -34.6037, lon: -58.3816 },
  { name: 'Santiago', country: 'CL', lat: -33.4489, lon: -70.6693 },
  { name: 'Lima', country: 'PE', lat: -12.0464, lon: -77.0428 },
  { name: 'Bogotá', country: 'CO', lat: 4.711, lon: -74.0721 },
  // Oceania & Africa
  { name: 'Sydney', country: 'AU', lat: -33.8688, lon: 151.2093 },
  { name: 'Melbourne', country: 'AU', lat: -37.8136, lon: 144.9631 },
  { name: 'Brisbane', country: 'AU', lat: -27.4705, lon: 153.026 },
  { name: 'Auckland', country: 'NZ', lat: -36.8509, lon: 174.7645 },
  { name: 'Queenstown', country: 'NZ', lat: -45.0312, lon: 168.6626 },
  { name: 'Cairo', country: 'EG', lat: 30.0444, lon: 31.2357 },
  { name: 'Cape Town', country: 'ZA', lat: -33.9249, lon: 18.4241 },
  { name: 'Nairobi', country: 'KE', lat: -1.2921, lon: 36.8219 },
  { name: 'Marrakech', country: 'MA', lat: 31.6295, lon: -7.9811 },
  { name: 'Lagos', country: 'NG', lat: 6.5244, lon: 3.3792 },
];

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function lookupNearestCity(
  lat: number,
  lon: number,
  maxDistanceKm = 180
): { label: string; city: string; country: string; distanceKm: number } {
  let best = OFFLINE_CITIES[0];
  let bestDist = Infinity;
  for (const c of OFFLINE_CITIES) {
    const d = haversineKm(lat, lon, c.lat, c.lon);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  if (bestDist <= maxDistanceKm) {
    return {
      label: `${best.name}, ${best.country}`,
      city: best.name,
      country: best.country,
      distanceKm: Math.round(bestDist),
    };
  }
  const latStr = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}`;
  const lonStr = `${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
  return {
    label: `${latStr}, ${lonStr}`,
    city: `${latStr}, ${lonStr}`,
    country: '',
    distanceKm: Math.round(bestDist),
  };
}
