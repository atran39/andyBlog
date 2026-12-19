import type { WorkoutWeather } from './types';

export function describeWmoCode(code?: number | null): {
  label: string;
  icon: string;
} {
  if (code === null || code === undefined || Number.isNaN(code)) {
    return { label: 'Conditions', icon: '○' };
  }
  if (code === 0) return { label: 'Clear', icon: '☀' };
  if (code === 1 || code === 2) return { label: 'Partly cloudy', icon: '⛅' };
  if (code === 3) return { label: 'Overcast', icon: '☁' };
  if (code === 45 || code === 48) return { label: 'Fog', icon: '🌫' };
  if (code >= 51 && code <= 57) return { label: 'Drizzle', icon: '🌦' };
  if (code >= 61 && code <= 67) return { label: 'Rain', icon: '🌧' };
  if (code >= 71 && code <= 77) return { label: 'Snow', icon: '❄' };
  if (code >= 80 && code <= 82) return { label: 'Showers', icon: '🌦' };
  if (code >= 85 && code <= 86) return { label: 'Snow showers', icon: '❄' };
  if (code >= 95) return { label: 'Thunderstorm', icon: '⛈' };
  return { label: 'Mixed', icon: '⛅' };
}

interface OpenMeteoHourlyResponse {
  hourly?: {
    time?: string[];
    temperature_2m?: Array<number | null>;
    apparent_temperature?: Array<number | null>;
    relative_humidity_2m?: Array<number | null>;
    wind_speed_10m?: Array<number | null>;
    weather_code?: Array<number | null>;
  };
}

/**
 * Fetches exact hourly weather for a workout's GPS start point and timestamp
 * using Open-Meteo (100% free, no API key required).
 * Uses Forecast API for recent workouts (<= 5 days) and Archive API for older dates.
 */
export async function fetchWorkoutWeather(
  lat: number,
  lng: number,
  occurredAtIso: string,
): Promise<WorkoutWeather | undefined> {
  const dt = new Date(occurredAtIso);
  if (Number.isNaN(dt.getTime())) return undefined;

  const dateStr = dt.toISOString().slice(0, 10);
  const hourIndex = dt.getUTCHours();
  const ageDays = (Date.now() - dt.getTime()) / (24 * 60 * 60 * 1000);

  const baseUrl =
    ageDays <= 5
      ? 'https://api.open-meteo.com/v1/forecast'
      : 'https://archive-api.open-meteo.com/v1/archive';

  const params = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lng.toFixed(4),
    start_date: dateStr,
    end_date: dateStr,
    hourly:
      'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code',
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    timezone: 'UTC',
  });

  try {
    const res = await fetch(`${baseUrl}?${params.toString()}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return undefined;

    const data = (await res.json()) as OpenMeteoHourlyResponse;
    const h = data.hourly;
    if (!h?.temperature_2m || h.temperature_2m.length === 0) return undefined;

    const idx = Math.min(Math.max(0, hourIndex), h.temperature_2m.length - 1);
    const temp = h.temperature_2m[idx];
    if (typeof temp !== 'number' || !Number.isFinite(temp)) return undefined;

    const feels = h.apparent_temperature?.[idx];
    const humidity = h.relative_humidity_2m?.[idx];
    const wind = h.wind_speed_10m?.[idx];
    const code = h.weather_code?.[idx];
    const { label } = describeWmoCode(code);

    return {
      tempF: Math.round(temp),
      feelsLikeF: typeof feels === 'number' ? Math.round(feels) : undefined,
      humidity: typeof humidity === 'number' ? Math.round(humidity) : undefined,
      windMph: typeof wind === 'number' ? Math.round(wind) : undefined,
      weatherCode: typeof code === 'number' ? code : undefined,
      condition: label,
    };
  } catch {
    return undefined;
  }
}
