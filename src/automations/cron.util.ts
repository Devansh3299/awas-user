/**
 * Pure 5-field cron evaluator (minute hour day-of-month month day-of-week) with IANA timezone support
 * (including fractional-hour offsets like Asia/Kolkata UTC+05:30 and DST transitions).
 */

function parseCronField(
  field: string,
  min: number,
  max: number,
  allowSevenAsZero = false,
): Set<number> {
  const values = new Set<number>();
  const parts = String(field || '*').trim().split(',');

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;

    const [rangeStr, stepStr] = part.split('/');
    const step = stepStr ? Math.max(1, parseInt(stepStr, 10) || 1) : 1;

    let start = min;
    let end = max;

    if (rangeStr === '*') {
      start = min;
      end = max;
    } else if (rangeStr.includes('-')) {
      const [s, e] = rangeStr.split('-').map((n) => parseInt(n, 10));
      if (!Number.isNaN(s) && !Number.isNaN(e)) {
        start = Math.max(min, s);
        end = Math.min(max, e);
      }
    } else {
      const single = parseInt(rangeStr, 10);
      if (!Number.isNaN(single)) {
        start = single;
        end = stepStr ? max : single;
      }
    }

    for (let v = start; v <= end; v += step) {
      const normalized = allowSevenAsZero && v === 7 ? 0 : v;
      if (normalized >= min && normalized <= max) {
        values.add(normalized);
      }
    }
  }

  return values;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function createZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let safeTz = timeZone || 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
  } catch {
    safeTz = 'UTC';
    return new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
  }
}

function getZonedDateParts(
  date: Date,
  dtf: Intl.DateTimeFormat,
): {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
} {
  const parts = dtf.formatToParts(date);
  let minute = 0;
  let hour = 0;
  let dayOfMonth = 1;
  let month = 1;
  let dayOfWeek = 0;

  for (const p of parts) {
    if (p.type === 'minute') minute = parseInt(p.value, 10);
    else if (p.type === 'hour') hour = parseInt(p.value, 10) % 24;
    else if (p.type === 'day') dayOfMonth = parseInt(p.value, 10);
    else if (p.type === 'month') month = parseInt(p.value, 10);
    else if (p.type === 'weekday') dayOfWeek = WEEKDAY_MAP[p.value] ?? 0;
  }

  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

export function computeNextCronDate(
  cronExp?: string | null,
  timezone = 'UTC',
  fromDate: Date = new Date(),
): Date {
  if (!cronExp || typeof cronExp !== 'string') {
    return new Date(fromDate.getTime() + 60 * 60 * 1000);
  }

  const fields = cronExp.trim().split(/\s+/);
  if (fields.length !== 5) {
    return new Date(fromDate.getTime() + 60 * 60 * 1000);
  }

  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const daysOfWeek = parseCronField(fields[4], 0, 7, true);

  if (
    minutes.size === 0 ||
    hours.size === 0 ||
    daysOfMonth.size === 0 ||
    months.size === 0 ||
    daysOfWeek.size === 0
  ) {
    return new Date(fromDate.getTime() + 60 * 60 * 1000);
  }

  const domWildcard = fields[2].trim() === '*';
  const dowWildcard = fields[4].trim() === '*';
  const dtf = createZonedFormatter(timezone);

  const candidate = new Date(fromDate.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxTimestamp = fromDate.getTime() + 366 * 24 * 60 * 60 * 1000;
  let guard = 0;
  while (candidate.getTime() <= maxTimestamp && guard < 100_000) {
    guard++;
    const z = getZonedDateParts(candidate, dtf);

    if (!months.has(z.month)) {
      const minsUntilTomorrow = Math.max(1, (23 - z.hour) * 60 + (60 - z.minute));
      candidate.setTime(candidate.getTime() + minsUntilTomorrow * 60_000);
      continue;
    }

    const domMatch = daysOfMonth.has(z.dayOfMonth);
    const dowMatch = daysOfWeek.has(z.dayOfWeek);
    const dayMatches =
      domWildcard && dowWildcard
        ? true
        : domWildcard
          ? dowMatch
          : dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      const minsUntilTomorrow = Math.max(1, (23 - z.hour) * 60 + (60 - z.minute));
      candidate.setTime(candidate.getTime() + minsUntilTomorrow * 60_000);
      continue;
    }

    if (!hours.has(z.hour)) {
      const minsUntilNextHour = Math.max(1, 60 - z.minute);
      candidate.setTime(candidate.getTime() + minsUntilNextHour * 60_000);
      continue;
    }

    if (minutes.has(z.minute)) {
      return candidate;
    }

    candidate.setTime(candidate.getTime() + 60_000);
  }

  return new Date(fromDate.getTime() + 24 * 60 * 60 * 1000);
}
