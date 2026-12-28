import type { UnifiedFeedItem } from './types';

export type WorkoutThemeKey =
  | 'snow'
  | 'rain'
  | 'clear'
  | 'partly-cloudy'
  | 'overcast'
  | 'default';

export interface WorkoutTheme {
  key: WorkoutThemeKey;
  isSnowSport: boolean;
  cardClass: string;
  sourceDotClass: string;
  badgeClass: string;
  weatherPillClass: string;
  kpiWrapClass: string;
  kpiLabelClass: string;
  mapBorderClass: string;
  mapFallbackBgClass: string;
  mapChipClass: string;
  mapChipLabel: string;
  svgRouteStroke: string;
  satCasingColor: string;
  satCasingOpacity: number;
  satRouteColor: string;
  topoRouteColor: string;
}

const THEMES: Record<WorkoutThemeKey, Omit<WorkoutTheme, 'isSnowSport'>> = {
  snow: {
    key: 'snow',
    cardClass: 'weather-card-snow border-sky-200/85 hover:border-sky-300',
    sourceDotClass: 'bg-sky-500',
    badgeClass: 'bg-sky-100/80 border-sky-200/90 text-sky-800',
    weatherPillClass: 'border-sky-200/80 bg-white/90',
    kpiWrapClass: 'bg-sky-50/75 border-sky-200/75',
    kpiLabelClass: 'text-sky-800/70',
    mapBorderClass: 'border-sky-200/85',
    mapFallbackBgClass: 'weather-grid-snow',
    mapChipClass: 'bg-sky-950/70 border-sky-300/25',
    mapChipLabel: '❄ Alpine GPS · privacy-trimmed',
    svgRouteStroke: '#0284c7',
    satCasingColor: '#0c4a6e',
    satCasingOpacity: 0.8,
    satRouteColor: '#38bdf8',
    topoRouteColor: '#0284c7',
  },
  rain: {
    key: 'rain',
    cardClass: 'weather-card-rain border-slate-300/80 hover:border-slate-400/80',
    sourceDotClass: 'bg-blue-500',
    badgeClass: 'bg-slate-100 border-slate-300/80 text-slate-700',
    weatherPillClass: 'border-slate-300/70 bg-white/85',
    kpiWrapClass: 'bg-slate-100/70 border-slate-200/90',
    kpiLabelClass: 'text-slate-600/85',
    mapBorderClass: 'border-slate-300/80',
    mapFallbackBgClass: 'weather-grid-rain',
    mapChipClass: 'bg-slate-900/75 border-blue-300/20',
    mapChipLabel: '🌧 Rain GPS · privacy-trimmed',
    svgRouteStroke: '#2563eb',
    satCasingColor: '#0f172a',
    satCasingOpacity: 0.8,
    satRouteColor: '#60a5fa',
    topoRouteColor: '#2563eb',
  },
  clear: {
    key: 'clear',
    cardClass: 'weather-card-clear border-amber-200/80 hover:border-amber-300/90',
    sourceDotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-50 border-amber-200/90 text-amber-800',
    weatherPillClass: 'border-amber-200/75 bg-white/90',
    kpiWrapClass: 'bg-amber-50/60 border-amber-200/70',
    kpiLabelClass: 'text-amber-900/65',
    mapBorderClass: 'border-amber-200/80',
    mapFallbackBgClass: 'weather-grid-clear',
    mapChipClass: 'bg-zinc-950/65 border-amber-200/20',
    mapChipLabel: '☀ GPS · privacy-trimmed',
    svgRouteStroke: '#d3381c',
    satCasingColor: '#1b1917',
    satCasingOpacity: 0.72,
    satRouteColor: '#f97316',
    topoRouteColor: '#d3381c',
  },
  'partly-cloudy': {
    key: 'partly-cloudy',
    cardClass: 'weather-card-partly border-hairline hover:border-sky-200',
    sourceDotClass: 'bg-accent',
    badgeClass: 'bg-accent-soft border-accent/25 text-accent',
    weatherPillClass: 'border-hairline bg-white/90',
    kpiWrapClass: 'bg-stone-50/85 border-hairline/80',
    kpiLabelClass: 'text-muted',
    mapBorderClass: 'border-hairline',
    mapFallbackBgClass: 'route-grid-bg',
    mapChipClass: 'bg-zinc-950/65 border-white/10',
    mapChipLabel: '⛅ GPS · privacy-trimmed',
    svgRouteStroke: '#d3381c',
    satCasingColor: '#1b1917',
    satCasingOpacity: 0.72,
    satRouteColor: '#ef4d2f',
    topoRouteColor: '#d3381c',
  },
  overcast: {
    key: 'overcast',
    cardClass: 'weather-card-overcast border-stone-300/75 hover:border-stone-400/70',
    sourceDotClass: 'bg-stone-500',
    badgeClass: 'bg-stone-100 border-stone-300/80 text-stone-700',
    weatherPillClass: 'border-stone-300/70 bg-white/85',
    kpiWrapClass: 'bg-stone-100/70 border-stone-200/90',
    kpiLabelClass: 'text-stone-600/85',
    mapBorderClass: 'border-stone-300/75',
    mapFallbackBgClass: 'weather-grid-overcast',
    mapChipClass: 'bg-zinc-900/70 border-white/15',
    mapChipLabel: '☁ GPS · privacy-trimmed',
    svgRouteStroke: '#d3381c',
    satCasingColor: '#1b1917',
    satCasingOpacity: 0.74,
    satRouteColor: '#ef4d2f',
    topoRouteColor: '#d3381c',
  },
  default: {
    key: 'default',
    cardClass: 'border-hairline bg-surface hover:border-zinc-300/90',
    sourceDotClass: 'bg-accent',
    badgeClass: 'bg-accent-soft border-accent/25 text-accent',
    weatherPillClass: 'border-hairline bg-paper',
    kpiWrapClass: 'bg-stone-50/90 border-hairline/80',
    kpiLabelClass: 'text-muted',
    mapBorderClass: 'border-hairline',
    mapFallbackBgClass: 'route-grid-bg',
    mapChipClass: 'bg-zinc-950/65 border-white/10',
    mapChipLabel: 'Garmin GPS · privacy-trimmed',
    svgRouteStroke: '#d3381c',
    satCasingColor: '#1b1917',
    satCasingOpacity: 0.72,
    satRouteColor: '#ef4d2f',
    topoRouteColor: '#d3381c',
  },
};

export function resolveWorkoutTheme(item: UnifiedFeedItem): WorkoutTheme {
  if (item.category !== 'fitness') {
    return { ...THEMES.default, isSnowSport: false };
  }

  const sportStr = String(item.metadata.sportType ?? item.subtitle ?? '');
  const isSnowSport = /(ski|snow|board)/i.test(sportStr);

  if (isSnowSport) {
    return { ...THEMES.snow, isSnowSport: true };
  }

  const weather = item.metadata.weather;
  if (!weather) {
    return { ...THEMES.default, isSnowSport: false };
  }

  const code = weather.weatherCode;
  const cond = String(weather.condition ?? '').toLowerCase();

  // Snow / Snow showers (WMO 71-77, 85-86)
  if (
    (typeof code === 'number' &&
      ((code >= 71 && code <= 77) || (code >= 85 && code <= 86))) ||
    cond.includes('snow')
  ) {
    return { ...THEMES.snow, isSnowSport: false };
  }

  // Drizzle / Rain / Showers / Thunderstorm (WMO 51-67, 80-82, 95-99)
  if (
    (typeof code === 'number' &&
      ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95)) ||
    cond.includes('rain') ||
    cond.includes('drizzle') ||
    cond.includes('shower') ||
    cond.includes('thunder')
  ) {
    return { ...THEMES.rain, isSnowSport: false };
  }

  // Clear sky (WMO 0)
  if (code === 0 || cond === 'clear') {
    return { ...THEMES.clear, isSnowSport: false };
  }

  // Partly cloudy (WMO 1-2)
  if (code === 1 || code === 2 || cond.includes('partly')) {
    return { ...THEMES['partly-cloudy'], isSnowSport: false };
  }

  // Overcast / Fog (WMO 3, 45, 48)
  if (
    code === 3 ||
    code === 45 ||
    code === 48 ||
    cond.includes('overcast') ||
    cond.includes('fog')
  ) {
    return { ...THEMES.overcast, isSnowSport: false };
  }

  return { ...THEMES.default, isSnowSport: false };
}

export function getWorkoutThemeByKey(key: WorkoutThemeKey): Omit<WorkoutTheme, 'isSnowSport'> {
  return THEMES[key] ?? THEMES.default;
}
