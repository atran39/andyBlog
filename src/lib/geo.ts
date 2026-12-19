const EARTH_RADIUS_METERS = 6_371_000;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(
  a: [number, number],
  b: [number, number],
): number {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Removes points within `trimMeters` of the start and end of a GPS track
 * to avoid revealing home/office addresses on a public blog.
 */
export function trimPrivacyZones(
  points: [number, number][],
  trimMeters = 200,
): [number, number][] {
  if (points.length < 10 || trimMeters <= 0) return points;

  const start = points[0];
  const end = points[points.length - 1];

  let startIdx = 0;
  while (
    startIdx < points.length - 1 &&
    haversineMeters(start, points[startIdx]) < trimMeters
  ) {
    startIdx++;
  }

  let endIdx = points.length - 1;
  while (
    endIdx > startIdx &&
    haversineMeters(end, points[endIdx]) < trimMeters
  ) {
    endIdx--;
  }

  const trimmed = points.slice(startIdx, endIdx + 1);
  return trimmed.length >= 6 ? trimmed : [];
}

/**
 * Uniformly downsamples a GPS track to at most `maxPoints` points
 * while preserving start, end, and clean visual fidelity for SVG route cards.
 */
export function simplifyPath(
  points: [number, number][],
  maxPoints = 90,
): [number, number][] {
  if (points.length <= maxPoints) {
    return points.map(([lat, lng]) => [
      Number(lat.toFixed(5)),
      Number(lng.toFixed(5)),
    ]);
  }

  const result: [number, number][] = [];
  const step = (points.length - 1) / (maxPoints - 1);

  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.min(points.length - 1, Math.round(i * step));
    const [lat, lng] = points[idx];
    result.push([Number(lat.toFixed(5)), Number(lng.toFixed(5))]);
  }

  return result;
}

/**
 * Projects a `[lat, lng][]` GPS polyline into a clean aspect-ratio-corrected SVG path string.
 */
export function pointsToSvgPath(
  points: [number, number][],
  width = 280,
  height = 132,
  padding = 14,
): { d: string; start: [number, number]; end: [number, number] } | null {
  if (!points || points.length < 2) return null;

  const avgLat =
    points.reduce((sum, [lat]) => sum + lat, 0) / points.length;
  const cosLat = Math.cos(toRad(avgLat)) || 1;

  const projected = points.map(([lat, lng]) => [lng * cosLat, lat] as const);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const [x, y] of projected) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);

  const innerW = width - padding * 2;
  const innerH = height - padding * 2;
  const scale = Math.min(innerW / spanX, innerH / spanY);

  const offsetX = padding + (innerW - spanX * scale) / 2;
  const offsetY = padding + (innerH - spanY * scale) / 2;

  const coords: [number, number][] = projected.map(([x, y]) => [
    Number((offsetX + (x - minX) * scale).toFixed(1)),
    Number((height - (offsetY + (y - minY) * scale)).toFixed(1)),
  ]);

  const d = coords
    .map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x} ${y}`)
    .join(' ');

  return {
    d,
    start: coords[0],
    end: coords[coords.length - 1],
  };
}
