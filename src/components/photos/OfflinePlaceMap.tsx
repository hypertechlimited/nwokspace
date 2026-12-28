/**
 * @file OfflinePlaceMap.tsx
 * @description Offline-first interactive SVG world pin map for Afno Photos.
 * Zero external map tiles, network requests, or geocoding APIs.
 */

import React, { useMemo, useState } from 'react';
import { MapPin, ZoomIn, ZoomOut, RotateCcw } from 'lucide-react';
import { IconButton } from '../ui/primitives';

export interface MapPlacePin {
  id: string;
  label: string;
  lat: number;
  lon: number;
  count: number;
}

interface OfflinePlaceMapProps {
  pins: MapPlacePin[];
  selectedPlaceId?: string | null;
  onSelectPlace: (placeId: string) => void;
}

function projectEquirectangular(lat: number, lon: number, w: number, h: number): { x: number; y: number } {
  const x = ((lon + 180) / 360) * w;
  const y = ((90 - lat) / 180) * h;
  return { x, y };
}

// Simplified continent silhouettes in lon/lat polygons for offline spatial orientation
const CONTINENTS: string[] = [
  // North America
  '-168,66 -140,70 -95,70 -65,60 -55,48 -75,35 -82,25 -95,18 -85,10 -78,8 -88,16 -105,20 -117,32 -125,48 -148,60 -168,66',
  // South America
  '-78,10 -62,10 -50,0 -35,-8 -40,-23 -55,-35 -68,-54 -75,-48 -72,-20 -81,-5 -78,10',
  // Europe
  '-10,36 0,44 -4,52 10,55 15,65 30,70 42,60 40,48 28,42 18,40 10,43 0,38 -10,36',
  // Africa
  '-17,15 -5,35 12,37 32,31 44,12 51,10 40,-12 32,-26 20,-35 12,-20 8,4 -5,5 -17,15',
  // Asia
  '28,42 42,60 65,70 105,72 145,68 170,64 145,50 132,35 122,30 112,20 102,4 95,18 82,8 72,22 58,24 44,14 35,34 28,42',
  // Australia
  '114,-22 128,-14 142,-12 153,-26 149,-38 136,-35 116,-34 114,-22',
];

const MAP_W = 720;
const MAP_H = 360;

export const OfflinePlaceMap: React.FC<OfflinePlaceMapProps> = ({
  pins,
  selectedPlaceId,
  onSelectPlace,
}) => {
  const [zoom, setZoom] = useState(1);

  const continentPaths = useMemo(() => {
    return CONTINENTS.map((poly) => {
      const pts = poly.split(' ').map((pair) => {
        const [lon, lat] = pair.split(',').map(Number);
        const p = projectEquirectangular(lat, lon, MAP_W, MAP_H);
        return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      });
      return `M ${pts.join(' L ')} Z`;
    });
  }, []);

  const viewBox = useMemo(() => {
    const w = MAP_W / zoom;
    const h = MAP_H / zoom;
    let cx = MAP_W / 2;
    let cy = MAP_H / 2;
    const active = pins.find((p) => p.id === selectedPlaceId);
    if (active && zoom > 1) {
      const proj = projectEquirectangular(active.lat, active.lon, MAP_W, MAP_H);
      cx = proj.x;
      cy = proj.y;
    } else if (pins.length > 0 && zoom > 1) {
      const proj = projectEquirectangular(pins[0].lat, pins[0].lon, MAP_W, MAP_H);
      cx = proj.x;
      cy = proj.y;
    }
    const x = Math.max(0, Math.min(MAP_W - w, cx - w / 2));
    const y = Math.max(0, Math.min(MAP_H - h, cy - h / 2));
    return `${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`;
  }, [zoom, pins, selectedPlaceId]);

  return (
    <div
      className="relative overflow-hidden rounded-[8px] border"
      style={{ backgroundColor: 'var(--bg-rail)', borderColor: 'var(--border-hairline)' }}
    >
      <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1 rounded-[6px] border p-0.5" style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-hairline)' }}>
        <IconButton size="xs" onClick={() => setZoom((z) => Math.min(4, z * 1.4))} title="Zoom in" aria-label="Zoom in">
          <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton size="xs" onClick={() => setZoom((z) => Math.max(1, z / 1.4))} title="Zoom out" aria-label="Zoom out">
          <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton size="xs" onClick={() => setZoom(1)} title="Reset view" aria-label="Reset map view">
          <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>

      <svg
        viewBox={viewBox}
        className="h-[260px] w-full select-none sm:h-[310px]"
        role="img"
        aria-label="Offline photo places map"
      >
        {/* Subtle graticule lines */}
        {[-60, -30, 0, 30, 60].map((lat) => {
          const y = ((90 - lat) / 180) * MAP_H;
          return (
            <line
              key={`lat-${lat}`}
              x1={0}
              y1={y}
              x2={MAP_W}
              y2={y}
              stroke="var(--border-hairline)"
              strokeWidth={0.5}
              strokeDasharray="3 4"
            />
          );
        })}
        {[-120, -60, 0, 60, 120].map((lon) => {
          const x = ((lon + 180) / 360) * MAP_W;
          return (
            <line
              key={`lon-${lon}`}
              x1={x}
              y1={0}
              x2={x}
              y2={MAP_H}
              stroke="var(--border-hairline)"
              strokeWidth={0.5}
              strokeDasharray="3 4"
            />
          );
        })}

        {/* Offline continent silhouettes */}
        {continentPaths.map((d, i) => (
          <path
            key={i}
            d={d}
            fill="var(--bg-surface)"
            stroke="var(--border-strong)"
            strokeWidth={0.75}
            opacity={0.92}
          />
        ))}

        {/* Cluster pins */}
        {pins.map((pin) => {
          const { x, y } = projectEquirectangular(pin.lat, pin.lon, MAP_W, MAP_H);
          const selected = pin.id === selectedPlaceId;
          const r = Math.min(13, 5 + Math.sqrt(pin.count) * 1.6) / Math.sqrt(zoom);
          return (
            <g
              key={pin.id}
              onClick={() => onSelectPlace(pin.id)}
              className="cursor-pointer"
              role="button"
              aria-label={`${pin.label}: ${pin.count} photos`}
            >
              <circle
                cx={x}
                cy={y}
                r={r * 1.4}
                fill="var(--accent)"
                opacity={selected ? 0.35 : 0.16}
              />
              <circle
                cx={x}
                cy={y}
                r={r}
                fill={selected ? 'var(--accent)' : 'var(--text-primary)'}
                stroke="var(--bg-canvas)"
                strokeWidth={1.2 / Math.sqrt(zoom)}
              />
              <title>{`${pin.label} (${pin.count})`}</title>
            </g>
          );
        })}
      </svg>

      <div
        className="flex items-center justify-between border-t px-3.5 py-2 text-[11px]"
        style={{ borderColor: 'var(--border-hairline)', color: 'var(--text-muted)' }}
      >
        <span className="flex items-center gap-1.5">
          <MapPin className="h-3.5 w-3.5" strokeWidth={1.5} style={{ color: 'var(--accent)' }} />
          Offline vector map · zero external tile requests
        </span>
        <span className="tabular-nums">{pins.length} locations</span>
      </div>
    </div>
  );
};
