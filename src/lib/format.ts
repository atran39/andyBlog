export const SITE_TIMEZONE = 'America/Los_Angeles';

export function getDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SITE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function formatDayHeading(
  iso: string,
  nowDate = new Date(),
): {
  dayKey: string;
  year: number;
  primary: string;
  secondary: string | null;
  isToday: boolean;
} {
  const date = new Date(iso);
  const dayKey = getDayKey(iso);
  const year = Number(dayKey.slice(0, 4)) || date.getUTCFullYear();

  const todayKey = getDayKey(nowDate.toISOString());
  const yesterdayKey = getDayKey(
    new Date(nowDate.getTime() - 24 * 60 * 60 * 1000).toISOString(),
  );
  const currentYear = Number(todayKey.slice(0, 4));

  const shortWithWeekday = new Intl.DateTimeFormat('en-US', {
    timeZone: SITE_TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(date);

  if (dayKey === todayKey) {
    return {
      dayKey,
      year,
      primary: 'Today',
      secondary: shortWithWeekday,
      isToday: true,
    };
  }

  if (dayKey === yesterdayKey) {
    return {
      dayKey,
      year,
      primary: 'Yesterday',
      secondary: shortWithWeekday,
      isToday: false,
    };
  }

  if (year === currentYear) {
    return {
      dayKey,
      year,
      primary: shortWithWeekday,
      secondary: null,
      isToday: false,
    };
  }

  const withYear = new Intl.DateTimeFormat('en-US', {
    timeZone: SITE_TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);

  return {
    dayKey,
    year,
    primary: withYear,
    secondary: null,
    isToday: false,
  };
}

export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: SITE_TIMEZONE,
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function formatFullDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: SITE_TIMEZONE,
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

export function formatRelativeDate(iso: string): string {
  const date = new Date(iso);
  const diffMs = Date.now() - date.getTime();
  if (Number.isNaN(diffMs)) return '';

  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;

  return formatShortDate(iso);
}

export function formatDistanceMiles(meters?: number): string | null {
  if (!meters || meters <= 0) return null;
  const miles = meters / 1609.344;
  return `${miles.toFixed(miles >= 10 ? 1 : 2)} mi`;
}

export function formatDuration(seconds?: number): string | null {
  if (!seconds || seconds <= 0) return null;
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.round(seconds % 60);

  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatPacePerMile(
  distanceMeters?: number,
  movingTimeSecs?: number,
): string | null {
  if (!distanceMeters || !movingTimeSecs || distanceMeters < 200) return null;
  const miles = distanceMeters / 1609.344;
  const secsPerMile = movingTimeSecs / miles;
  const mins = Math.floor(secsPerMile / 60);
  const secs = Math.round(secsPerMile % 60);
  if (secs === 60) return `${mins + 1}:00 /mi`;
  return `${mins}:${String(secs).padStart(2, '0')} /mi`;
}

export function formatElevationFeet(meters?: number): string | null {
  if (!meters || meters <= 0) return null;
  return `${Math.round(meters * 3.28084).toLocaleString()} ft`;
}

export function formatSleep(seconds?: number | null): string | null {
  if (!seconds || seconds <= 0) return null;
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.round((seconds % 3600) / 60);
  return `${hrs}h ${mins}m`;
}

export function formatStars(rating?: number | null): string {
  if (rating === null || rating === undefined || Number.isNaN(rating)) return '';
  const full = Math.floor(rating);
  const half = rating - full >= 0.25 && rating - full < 0.75;
  const roundedFull = rating - full >= 0.75 ? full + 1 : full;
  return '★'.repeat(roundedFull) + (half ? '½' : '');
}
