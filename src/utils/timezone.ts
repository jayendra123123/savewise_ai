/**
 * Timezone helpers built on Intl (no external dependency).
 */

export const isValidTimezone = (tz: unknown): tz is string => {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export interface ZonedParts {
  /** Calendar date in the zone, YYYY-MM-DD */
  date: string;
  /** Hour of day in the zone, 0-23 */
  hour: number;
  minute: number;
}

export const getZonedParts = (instant: Date, timeZone: string): ZonedParts => {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(instant);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: parseInt(get('hour'), 10) % 24,
    minute: parseInt(get('minute'), 10)
  };
};

/** Converts a calendar-day reminder slot in the account timezone into a UTC instant. */
export const getZonedReminderTime = (date: string, hour: number, timezone: string): Date => {
  const wallTime = Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
  const observed = (timestamp: number) => {
    const parts = getZonedParts(new Date(timestamp), timezone);
    return Date.parse(`${parts.date}T00:00:00Z`) + (parts.hour * 60 + parts.minute) * 60000;
  };
  const candidate = wallTime + (wallTime - observed(wallTime));
  return new Date(candidate + (wallTime - observed(candidate)));
};

/** Adds whole days to a YYYY-MM-DD string (calendar arithmetic, DST-safe) */
export const addDaysToDateStr = (dateStr: string, days: number): string => {
  const dt = new Date(`${dateStr}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
};
