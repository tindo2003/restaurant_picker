export interface OpeningPeriodDate {
  year: number;
  month: number;
  day: number;
}

export interface OpeningPeriodPoint {
  day: number; // 0 = Sunday .. 6 = Saturday
  hour: number; // 0..23
  minute: number; // 0..59
  date?: OpeningPeriodDate;
  truncated?: boolean;
}

export interface OpeningPeriod {
  open: OpeningPeriodPoint;
  close?: OpeningPeriodPoint;
}

export interface GoogleOpeningHoursLike {
  openNow?: boolean;
  weekdayDescriptions?: string[];
  periods?: OpeningPeriod[];
}

export interface MergedGoogleOpeningHours {
  openNow?: boolean;
  weekdayDescriptions?: string[];
  periods?: OpeningPeriod[];
}

export interface VenueLocalClock {
  dayOfWeek: number; // 0 = Sunday .. 6 = Saturday
  hour: number; // 0..23
  minute: number; // 0..59
  minutesOfDay: number; // 0..1439
}

export interface ParsedHoursInterval {
  /** Start minute of day [0..1439]. */
  startMin: number;
  /** End minute of day (1..1440] for same-day, or > 1440 (1440 + nextDayEndMin) for overnight. */
  endMin: number;
  /** True when the shift crosses past midnight into the next day (endMin > 1440). */
  overnight: boolean;
}

export interface ParsedDaySchedule {
  kind: 'open_24h' | 'closed' | 'intervals' | 'unparseable';
  intervals: ParsedHoursInterval[];
}

export interface EvaluateOpeningHoursInput {
  periods?: OpeningPeriod[] | null;
  weekdayDescriptions?: string[] | null;
  utcOffsetMinutes?: number | null;
  lat?: number | null;
  lng?: number | null;
  fallbackOpenNow?: boolean | null;
  fallbackTodayHours?: string | null;
  nowMs?: number;
}

export interface EvaluatedOpeningHours {
  isOpenNow: boolean | null;
  todayHours: string | null;
  isOvernightTail?: boolean;
}

export interface RestaurantHoursLike {
  isOpenNow: boolean | null;
  todayHours: string | null;
  lat?: number | null;
  lng?: number | null;
  utcOffsetMinutes?: number | null;
  weekdayDescriptions?: string[] | null;
  openingPeriods?: OpeningPeriod[] | null;
}

export interface ResolvedRestaurantOpenState {
  isOpenNow: boolean | null;
  statusLabel: 'Open now' | 'Closed' | 'Closed today' | null;
  hoursText: string | null;
}

const MINUTES_PER_DAY = 24 * 60;
const DEFAULT_FALLBACK_TIMEZONE = 'America/Los_Angeles';
export const MIN_UTC_OFFSET_MINUTES = -720; // UTC-12:00
export const MAX_UTC_OFFSET_MINUTES = 840; // UTC+14:00

const WEEKDAY_PREFIX_RE =
  /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\.?\s*:\s*/i;

const UNTIL_SEGMENT_RE =
  /^(?:open\s+)?until\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i;

const WEEKDAY_SHORT_TO_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_NAMES_BY_JS_DAY = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatterForTimeZone(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Validates that a UTC offset is a finite number within valid Earth bounds
 * (UTC-12:00 to UTC+14:00, i.e. [-720, 840] minutes). Returns `null` otherwise.
 */
export function sanitizeUtcOffsetMinutes(
  utcOffsetMinutes: number | null | undefined,
): number | null {
  if (
    typeof utcOffsetMinutes !== 'number' ||
    !Number.isFinite(utcOffsetMinutes) ||
    utcOffsetMinutes < MIN_UTC_OFFSET_MINUTES ||
    utcOffsetMinutes > MAX_UTC_OFFSET_MINUTES
  ) {
    return null;
  }
  return utcOffsetMinutes;
}

/**
 * Coherent merge of Google Places `currentOpeningHours` and `regularOpeningHours`.
 * When `currentOpeningHours` provides any non-empty schedule (`periods` or `weekdayDescriptions`),
 * it is kept intact without backfilling the absent partner field from `regularOpeningHours`
 * (preventing holiday overrides from colliding with regular schedules).
 * Only falls back to `regularOpeningHours` schedule fields when `currentOpeningHours` has neither.
 */
export function mergeGoogleOpeningHours(
  current?: GoogleOpeningHoursLike | null,
  regular?: GoogleOpeningHoursLike | null,
): MergedGoogleOpeningHours {
  const currentHasPeriods =
    Array.isArray(current?.periods) && current.periods.length > 0;
  const currentHasDescriptions =
    Array.isArray(current?.weekdayDescriptions) &&
    current.weekdayDescriptions.length > 0;
  const currentHasSchedule = currentHasPeriods || currentHasDescriptions;

  const periods = currentHasSchedule
    ? currentHasPeriods
      ? current!.periods
      : undefined
    : Array.isArray(regular?.periods) && regular.periods.length > 0
      ? regular.periods
      : undefined;

  const weekdayDescriptions = currentHasSchedule
    ? currentHasDescriptions
      ? current!.weekdayDescriptions
      : undefined
    : Array.isArray(regular?.weekdayDescriptions) &&
        regular.weekdayDescriptions.length > 0
      ? regular.weekdayDescriptions
      : undefined;

  const openNow =
    typeof current?.openNow === 'boolean'
      ? current.openNow
      : typeof regular?.openNow === 'boolean'
        ? regular.openNow
        : undefined;

  return { openNow, weekdayDescriptions, periods };
}

/**
 * Infers an IANA timezone from venue coordinates when `utcOffsetMinutes` is unavailable.
 * Defaults to `America/Los_Angeles` for the Bay Area primary coverage region.
 */
export function inferFallbackTimeZone(
  lat?: number | null,
  lng?: number | null,
): string {
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  ) {
    return DEFAULT_FALLBACK_TIMEZONE;
  }

  // Hawaii
  if (lat >= 18 && lat <= 23.5 && lng >= -162 && lng <= -154) {
    return 'Pacific/Honolulu';
  }
  // Alaska
  if (lat >= 51 && lat <= 72 && lng >= -179 && lng <= -129) {
    return 'America/Anchorage';
  }
  // Contiguous US / North America bands
  if (lat >= 24 && lat <= 50 && lng >= -126 && lng <= -65) {
    // Arizona (no DST, MST year-round)
    if (lat >= 31.3 && lat <= 37.0 && lng >= -114.8 && lng <= -109.05) {
      return 'America/Phoenix';
    }
    if (lng < -114.5) return 'America/Los_Angeles';
    if (lng < -102) return 'America/Denver';
    if (lng < -87.5) return 'America/Chicago';
    return 'America/New_York';
  }

  return DEFAULT_FALLBACK_TIMEZONE;
}

/**
 * Computes the venue's local `(dayOfWeek, hour, minute)` wall-clock time at `nowMs`.
 * Never uses the host server's `new Date().getDay()` timezone.
 */
export function getVenueLocalClock(params: {
  nowMs?: number;
  utcOffsetMinutes?: number | null;
  lat?: number | null;
  lng?: number | null;
}): VenueLocalClock {
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)
      ? params.nowMs
      : Date.now();

  const validUtcOffset = sanitizeUtcOffsetMinutes(params.utcOffsetMinutes);
  if (validUtcOffset !== null) {
    const shifted = new Date(nowMs + validUtcOffset * 60_000);
    const dayOfWeek = shifted.getUTCDay();
    const hour = shifted.getUTCHours();
    const minute = shifted.getUTCMinutes();
    return {
      dayOfWeek,
      hour,
      minute,
      minutesOfDay: hour * 60 + minute,
    };
  }

  const timeZone = inferFallbackTimeZone(params.lat, params.lng);
  const parts = getFormatterForTimeZone(timeZone).formatToParts(new Date(nowMs));
  let dayOfWeek = 0;
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    if (part.type === 'weekday') {
      const key = part.value.slice(0, 3).toLowerCase();
      if (key in WEEKDAY_SHORT_TO_INDEX) {
        dayOfWeek = WEEKDAY_SHORT_TO_INDEX[key];
      }
    } else if (part.type === 'hour') {
      const parsed = Number.parseInt(part.value, 10);
      hour = Number.isFinite(parsed) ? parsed % 24 : 0;
    } else if (part.type === 'minute') {
      const parsed = Number.parseInt(part.value, 10);
      minute = Number.isFinite(parsed) ? parsed : 0;
    }
  }

  return {
    dayOfWeek,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Normalizes Unicode narrow/thin/non-breaking spaces (`\u202f`, `\u2009`, `\u00a0`, etc.)
 * into clean ASCII spaces and collapses repeated whitespace.
 */
export function normalizeHoursWhitespace(text: string): string {
  return text
    .replace(/[\u00a0\u2007\u2009\u200a\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripWeekdayPrefix(line: string): string {
  const cleaned = normalizeHoursWhitespace(line);
  return cleaned.replace(WEEKDAY_PREFIX_RE, '').trim();
}

function extractDescriptionForDay(
  weekdayDescriptions: string[],
  dayOfWeek: number,
): string | null {
  if (weekdayDescriptions.length === 0) return null;

  const targetName = WEEKDAY_NAMES_BY_JS_DAY[((dayOfWeek % 7) + 7) % 7];
  const byName = weekdayDescriptions.find((line) =>
    normalizeHoursWhitespace(line).toLowerCase().startsWith(`${targetName}:`),
  );
  if (byName) {
    return stripWeekdayPrefix(byName);
  }

  // Google weekdayDescriptions starts on Monday (index 0) and ends on Sunday (index 6).
  const googleIdx = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const line = weekdayDescriptions[googleIdx];
  return line ? stripWeekdayPrefix(line) : null;
}

export function formatMinutes12h(totalMinutes: number): string {
  const normalized =
    ((totalMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour24 = Math.floor(normalized / 60);
  const minute = normalized % 60;
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minuteStr = String(minute).padStart(2, '0');
  return `${hour12}:${minuteStr} ${period}`;
}

function isClosedText(text: string): boolean {
  const cleaned = normalizeHoursWhitespace(text);
  return /^closed(?:\s+today)?(?:\s*(?:\([^)]*\)|:\s*[^0-9]*))?$/i.test(cleaned);
}

function isOpen24HoursText(text: string): boolean {
  const cleaned = normalizeHoursWhitespace(text);
  return /^(?:open\s+)?24\s*(?:hours|hrs|\/7)(?:\s*\([^)]*\))?$/i.test(cleaned);
}

function to24HourMinutes(
  hourRaw: number,
  minute: number,
  period: 'am' | 'pm',
): number | null {
  if (
    !Number.isFinite(hourRaw) ||
    !Number.isFinite(minute) ||
    hourRaw < 1 ||
    hourRaw > 12 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  const baseHour = hourRaw % 12;
  const hour24 = period === 'pm' ? baseHour + 12 : baseHour;
  return hour24 * 60 + minute;
}

function normalizeMeridiem(raw: string | undefined): 'am' | 'pm' | undefined {
  if (!raw) return undefined;
  const compact = raw.replace(/\./g, '').toLowerCase();
  if (compact === 'am' || compact === 'pm') return compact;
  return undefined;
}

interface InternalParsedDaySchedule {
  schedule: ParsedDaySchedule;
  allSegmentsParsed: boolean;
}

function parseHoursDayScheduleInternal(
  hoursText: string | null | undefined,
): InternalParsedDaySchedule {
  if (!hoursText) {
    return { schedule: { kind: 'unparseable', intervals: [] }, allSegmentsParsed: false };
  }

  const cleaned = stripWeekdayPrefix(hoursText);
  if (!cleaned) {
    return { schedule: { kind: 'unparseable', intervals: [] }, allSegmentsParsed: false };
  }

  if (isOpen24HoursText(cleaned)) {
    return { schedule: { kind: 'open_24h', intervals: [] }, allSegmentsParsed: true };
  }

  if (isClosedText(cleaned)) {
    return { schedule: { kind: 'closed', intervals: [] }, allSegmentsParsed: true };
  }

  const segments = cleaned
    .split(/\s*(?:[,;&/]|\band\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const intervals: ParsedHoursInterval[] = [];
  let parsedSegmentCount = 0;
  const EXTRA_TIME_TOKEN_RE =
    /\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}/i;

  for (const segment of segments) {
    // Handle formatted overnight-tail segments like "Until 2:00 AM" / "Open until 2:00 AM"
    const untilMatch = segment.match(UNTIL_SEGMENT_RE);
    if (untilMatch) {
      const endHourRaw = Number.parseInt(untilMatch[1], 10);
      const endMin = Number.parseInt(untilMatch[2] ?? '0', 10);
      const endPeriod = normalizeMeridiem(untilMatch[3]);
      if (endPeriod) {
        const endMinutes = to24HourMinutes(endHourRaw, endMin, endPeriod);
        if (endMinutes !== null) {
          intervals.push({
            startMin: 0,
            endMin: endMinutes === 0 ? MINUTES_PER_DAY : endMinutes,
            overnight: false,
          });
          const remainder = segment.slice(untilMatch[0].length);
          if (!EXTRA_TIME_TOKEN_RE.test(remainder)) {
            parsedSegmentCount++;
          }
          continue;
        }
      }
    }

    // Standard 12-hour range with optional minutes and optional start AM/PM
    const rangeMatch = segment.match(
      /(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*[–—−-]\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/i,
    );
    if (rangeMatch) {
      const startHourRaw = Number.parseInt(rangeMatch[1], 10);
      const startMin = Number.parseInt(rangeMatch[2] ?? '0', 10);
      const explicitStartPeriod = normalizeMeridiem(rangeMatch[3]);
      const endHourRaw = Number.parseInt(rangeMatch[4], 10);
      const endMin = Number.parseInt(rangeMatch[5] ?? '0', 10);
      const endPeriod = normalizeMeridiem(rangeMatch[6]);

      if (!endPeriod) continue;
      if (
        startHourRaw < 1 ||
        startHourRaw > 12 ||
        endHourRaw < 1 ||
        endHourRaw > 12 ||
        startMin < 0 ||
        startMin > 59 ||
        endMin < 0 ||
        endMin > 59
      ) {
        continue;
      }

      let startPeriod: 'am' | 'pm';
      if (explicitStartPeriod) {
        startPeriod = explicitStartPeriod;
      } else {
        // When start meridiem is omitted (e.g. "5:00 – 9:30 PM" vs "11:00 – 2:30 PM"),
        // inherit endPeriod if start precedes end within the 12-hour cycle, otherwise flip.
        const start12Min = (startHourRaw % 12) * 60 + startMin;
        const end12Min = (endHourRaw % 12) * 60 + endMin;
        startPeriod =
          start12Min < end12Min
            ? endPeriod
            : endPeriod === 'pm'
              ? 'am'
              : 'pm';
      }

      const startMinutes = to24HourMinutes(startHourRaw, startMin, startPeriod);
      const endMinutesRaw = to24HourMinutes(endHourRaw, endMin, endPeriod);
      if (startMinutes === null || endMinutesRaw === null) continue;

      if (startMinutes === endMinutesRaw) {
        // e.g. "12:00 AM – 12:00 AM"
        return { schedule: { kind: 'open_24h', intervals: [] }, allSegmentsParsed: true };
      }

      if (endMinutesRaw === 0) {
        // Closes right at midnight (end of today), not crossing past midnight
        intervals.push({
          startMin: startMinutes,
          endMin: MINUTES_PER_DAY,
          overnight: false,
        });
      } else if (endMinutesRaw < startMinutes) {
        // Overnight shift crossing midnight (e.g. 5:00 PM – 2:00 AM)
        intervals.push({
          startMin: startMinutes,
          endMin: MINUTES_PER_DAY + endMinutesRaw,
          overnight: true,
        });
      } else {
        intervals.push({
          startMin: startMinutes,
          endMin: endMinutesRaw,
          overnight: false,
        });
      }
      const matchIdx = rangeMatch.index ?? 0;
      const remainder =
        segment.slice(0, matchIdx) + segment.slice(matchIdx + rangeMatch[0].length);
      if (!EXTRA_TIME_TOKEN_RE.test(remainder)) {
        parsedSegmentCount++;
      }
      continue;
    }

    // Fallback 24-hour range (e.g. "11:00 – 22:00")
    const range24Match = segment.match(
      /^(\d{1,2}):(\d{2})\s*[–—−-]\s*(\d{1,2}):(\d{2})$/,
    );
    if (range24Match) {
      const sh = Number.parseInt(range24Match[1], 10);
      const sm = Number.parseInt(range24Match[2], 10);
      const eh = Number.parseInt(range24Match[3], 10);
      const em = Number.parseInt(range24Match[4], 10);
      if (
        sh <= 23 &&
        sm <= 59 &&
        em <= 59 &&
        (eh < 24 || (eh === 24 && em === 0))
      ) {
        const startMinutes = sh * 60 + sm;
        const endMinutesRaw = eh === 24 && em === 0 ? MINUTES_PER_DAY : eh * 60 + em;
        if (startMinutes === endMinutesRaw) {
          return { schedule: { kind: 'open_24h', intervals: [] }, allSegmentsParsed: true };
        }
        if (endMinutesRaw === 0) {
          intervals.push({
            startMin: startMinutes,
            endMin: MINUTES_PER_DAY,
            overnight: false,
          });
        } else if (endMinutesRaw < startMinutes) {
          intervals.push({
            startMin: startMinutes,
            endMin: MINUTES_PER_DAY + endMinutesRaw,
            overnight: true,
          });
        } else {
          intervals.push({
            startMin: startMinutes,
            endMin: endMinutesRaw,
            overnight: false,
          });
        }
        parsedSegmentCount++;
      }
    }
  }

  if (intervals.length === 0) {
    return { schedule: { kind: 'unparseable', intervals: [] }, allSegmentsParsed: false };
  }

  return {
    schedule: { kind: 'intervals', intervals },
    allSegmentsParsed: parsedSegmentCount === segments.length,
  };
}

/**
 * Parses a single-day hours string (e.g. `"11:00 AM – 2:30 PM, 5:00 – 9:30 PM"`,
 * `"5:00 PM – 2:00 AM"`, `"Open 24 hours"`, `"Closed"`, `"Until 2:00 AM"`).
 */
export function parseHoursDaySchedule(
  hoursText: string | null | undefined,
): ParsedDaySchedule {
  return parseHoursDayScheduleInternal(hoursText).schedule;
}

function isValidPeriodPoint(point: OpeningPeriodPoint | undefined): point is OpeningPeriodPoint {
  return Boolean(
    point &&
      typeof point.day === 'number' &&
      typeof point.hour === 'number' &&
      typeof point.minute === 'number' &&
      Number.isInteger(point.day) &&
      point.day >= 0 &&
      point.day <= 6 &&
      point.hour >= 0 &&
      point.hour <= 23 &&
      point.minute >= 0 &&
      point.minute <= 59,
  );
}

function toWeekMinutes(day: number, hour: number, minute: number): number {
  return (((day % 7) + 7) % 7) * MINUTES_PER_DAY + hour * 60 + minute;
}

interface PeriodEvaluation {
  isOpenNow: boolean;
  isOvernightTail: boolean;
  tailCloseMin: number | null;
  synthesizedTodayHours: string;
}

function isMidnightTruncatedCarryover(
  period: OpeningPeriod,
  dayOfWeek: number,
): boolean {
  const { open, close } = period;
  return Boolean(
    open.truncated === true &&
      open.day === dayOfWeek &&
      open.hour === 0 &&
      open.minute === 0 &&
      close &&
      close.day === dayOfWeek &&
      close.hour * 60 + close.minute > 0 &&
      !(close.hour === 23 && close.minute === 59),
  );
}

function evaluateStructuredPeriods(
  periods: OpeningPeriod[],
  local: VenueLocalClock,
): PeriodEvaluation | null {
  const validPeriods = periods.filter(
    (p) =>
      isValidPeriodPoint(p?.open) &&
      (p.close == null || isValidPeriodPoint(p.close)),
  );
  if (validPeriods.length === 0) return null;

  // Google Places API 24/7 convention: single period with day=0, hour=0, minute=0 and no close
  if (
    validPeriods.length === 1 &&
    !validPeriods[0].close &&
    validPeriods[0].open.day === 0 &&
    validPeriods[0].open.hour === 0 &&
    validPeriods[0].open.minute === 0
  ) {
    return {
      isOpenNow: true,
      isOvernightTail: false,
      tailCloseMin: null,
      synthesizedTodayHours: 'Open 24 hours',
    };
  }

  const nowW = toWeekMinutes(local.dayOfWeek, local.hour, local.minute);
  let isOpenNow = false;
  let isOpenFromToday = false;
  let tailCloseMin: number | null = null;

  for (const period of validPeriods) {
    const open = period.open;
    const close = period.close;

    if (!close) {
      // Open without close (open 24h from this open point)
      if (
        open.day === local.dayOfWeek &&
        local.minutesOfDay >= open.hour * 60 + open.minute
      ) {
        isOpenNow = true;
        isOpenFromToday = true;
      }
      continue;
    }

    const openW = toWeekMinutes(open.day, open.hour, open.minute);
    const closeW = toWeekMinutes(close.day, close.hour, close.minute);
    const inclusiveEnd = close.hour === 23 && close.minute === 59;

    let inside = false;
    if (openW === closeW) {
      inside = true;
    } else if (openW < closeW) {
      inside = inclusiveEnd
        ? nowW >= openW && nowW <= closeW
        : nowW >= openW && nowW < closeW;
    } else {
      // Wraps across Saturday 23:59 -> Sunday 00:00
      inside = inclusiveEnd
        ? nowW >= openW || nowW <= closeW
        : nowW >= openW || nowW < closeW;
    }

    if (inside) {
      isOpenNow = true;
      if (isMidnightTruncatedCarryover(period, local.dayOfWeek)) {
        const closeMin = close.hour * 60 + close.minute;
        if (closeMin > 0 && (tailCloseMin === null || closeMin > tailCloseMin)) {
          tailCloseMin = closeMin;
        }
      } else if (open.day === local.dayOfWeek) {
        isOpenFromToday = true;
      } else if (close.day === local.dayOfWeek) {
        const closeMin = close.hour * 60 + close.minute;
        if (closeMin > 0 && (tailCloseMin === null || closeMin > tailCloseMin)) {
          tailCloseMin = closeMin;
        }
      }
    }
  }

  const isOvernightTail = isOpenNow && !isOpenFromToday && tailCloseMin !== null;

  // Synthesize readable todayHours from today's periods as fallback when weekdayDescriptions absent
  const todaysPeriods = validPeriods
    .filter(
      (p) =>
        p.open.day === local.dayOfWeek &&
        !isMidnightTruncatedCarryover(p, local.dayOfWeek),
    )
    .sort(
      (a, b) =>
        a.open.hour * 60 + a.open.minute - (b.open.hour * 60 + b.open.minute),
    );

  let synthesizedTodayHours = 'Closed';
  if (todaysPeriods.length > 0) {
    const parts = todaysPeriods.map((p) => {
      const openMin = p.open.hour * 60 + p.open.minute;
      if (!p.close) {
        return openMin === 0
          ? 'Open 24 hours'
          : `${formatMinutes12h(openMin)} – 12:00 AM`;
      }
      const closeMin = p.close.hour * 60 + p.close.minute;
      if (
        openMin === 0 &&
        ((p.close.day !== p.open.day && closeMin === 0) ||
          (p.close.day === p.open.day && p.close.hour === 23 && p.close.minute === 59))
      ) {
        return 'Open 24 hours';
      }
      return `${formatMinutes12h(openMin)} – ${formatMinutes12h(closeMin)}`;
    });
    synthesizedTodayHours = parts.includes('Open 24 hours')
      ? 'Open 24 hours'
      : parts.join(', ');
  } else if (isOpenNow && !isOpenFromToday && tailCloseMin === null) {
    // A continuous multi-day period (e.g. Fri 17:00 -> Sun 02:00) spans across the entire current day.
    synthesizedTodayHours = 'Open 24 hours';
  }

  return {
    isOpenNow,
    isOvernightTail,
    tailCloseMin,
    synthesizedTodayHours,
  };
}

function isOpenInScheduleToday(
  schedule: ParsedDaySchedule,
  minutesOfDay: number,
  allowSelfOvernightTail: boolean,
): boolean | null {
  if (schedule.kind === 'open_24h') return true;
  if (schedule.kind === 'closed') return false;
  if (schedule.kind === 'unparseable') return null;

  for (const iv of schedule.intervals) {
    if (minutesOfDay >= iv.startMin && minutesOfDay < Math.min(iv.endMin, MINUTES_PER_DAY)) {
      return true;
    }
    if (allowSelfOvernightTail && iv.overnight && minutesOfDay < iv.endMin - MINUTES_PER_DAY) {
      return true;
    }
  }
  return false;
}

function findYesterdayOvernightTailCloseMin(
  yesterdaySchedule: ParsedDaySchedule,
  minutesOfDay: number,
): number | null {
  if (yesterdaySchedule.kind !== 'intervals') return null;
  let bestCloseMin: number | null = null;
  for (const iv of yesterdaySchedule.intervals) {
    if (!iv.overnight) continue;
    const tailClose = iv.endMin - MINUTES_PER_DAY;
    if (minutesOfDay < tailClose) {
      if (bestCloseMin === null || tailClose > bestCloseMin) {
        bestCloseMin = tailClose;
      }
    }
  }
  return bestCloseMin;
}

function formatTodayHoursWithOvernightTail(
  rawTodayHours: string | null,
  tailCloseMin: number,
  localMinutesOfDay: number,
): string {
  const cleaned = rawTodayHours ? normalizeHoursWhitespace(rawTodayHours) : null;
  const untilLabel = `Until ${formatMinutes12h(tailCloseMin)}`;

  if (!cleaned || isClosedText(cleaned)) {
    return untilLabel;
  }

  if (isOpen24HoursText(cleaned)) {
    return 'Open 24 hours';
  }

  // If today's own hours text already explains being open right now (e.g. same overnight
  // schedule "5:00 PM – 2:00 AM" checked at 1:00 AM), keep it clean without duplication.
  const todayParsed = parseHoursDaySchedule(cleaned);
  if (isOpenInScheduleToday(todayParsed, localMinutesOfDay, true) === true) {
    return cleaned;
  }

  return `${untilLabel}, ${cleaned}`;
}

/**
 * Evaluates a venue's live `isOpenNow` and localized `todayHours` at `nowMs`
 * using the venue's local timezone (via `utcOffsetMinutes` or coordinate-inferred timezone).
 *
 * Priority:
 * 1. Structured `periods` (24/7, split shifts, overnight & Sat->Sun wraparound)
 * 2. `weekdayDescriptions` (today + yesterday for overnight tails)
 * 3. `fallbackTodayHours` parsed in venue timezone, else `fallbackOpenNow ?? null`
 *
 * Guarantees zero contradiction between `isOpenNow` and `todayHours`.
 */
export function evaluateOpeningHours(
  input: EvaluateOpeningHoursInput,
): EvaluatedOpeningHours {
  const local = getVenueLocalClock({
    nowMs: input.nowMs,
    utcOffsetMinutes: input.utcOffsetMinutes,
    lat: input.lat,
    lng: input.lng,
  });

  const weekdayDescriptions =
    Array.isArray(input.weekdayDescriptions) && input.weekdayDescriptions.length > 0
      ? input.weekdayDescriptions
      : null;

  const rawTodayFromDescriptions = weekdayDescriptions
    ? extractDescriptionForDay(weekdayDescriptions, local.dayOfWeek)
    : null;
  const rawYesterdayFromDescriptions = weekdayDescriptions
    ? extractDescriptionForDay(weekdayDescriptions, (local.dayOfWeek + 6) % 7)
    : null;

  const normalizedFallbackToday = input.fallbackTodayHours
    ? stripWeekdayPrefix(input.fallbackTodayHours)
    : null;

  let todayHours = rawTodayFromDescriptions ?? normalizedFallbackToday;

  // Priority 1: Structured periods
  if (Array.isArray(input.periods) && input.periods.length > 0) {
    const periodEval = evaluateStructuredPeriods(input.periods, local);
    if (periodEval) {
      // Prefer weekdayDescriptions for display when available; otherwise synthesize
      // directly from today's structured periods (never reusing a stale fallbackTodayHours).
      const periodTodayHours =
        rawTodayFromDescriptions ?? periodEval.synthesizedTodayHours;

      if (periodTodayHours && isOpen24HoursText(periodTodayHours)) {
        return {
          isOpenNow: true,
          todayHours: 'Open 24 hours',
          isOvernightTail: false,
        };
      }

      if (periodEval.isOvernightTail && periodEval.tailCloseMin !== null) {
        return {
          isOpenNow: true,
          todayHours: formatTodayHoursWithOvernightTail(
            periodTodayHours,
            periodEval.tailCloseMin,
            local.minutesOfDay,
          ),
          isOvernightTail: true,
        };
      }

      const descParsed = rawTodayFromDescriptions
        ? parseHoursDayScheduleInternal(rawTodayFromDescriptions)
        : null;
      const descTailCloseMin = rawYesterdayFromDescriptions
        ? findYesterdayOvernightTailCloseMin(
            parseHoursDaySchedule(rawYesterdayFromDescriptions),
            local.minutesOfDay,
          )
        : null;

      if (descParsed?.allSegmentsParsed && descParsed.schedule.kind === 'open_24h') {
        return {
          isOpenNow: true,
          todayHours: 'Open 24 hours',
          isOvernightTail: false,
        };
      }

      const descOpenToday =
        descParsed?.allSegmentsParsed && descParsed.schedule.kind === 'intervals'
          ? isOpenInScheduleToday(descParsed.schedule, local.minutesOfDay, false)
          : null;

      // Handle midnight-split carryover periods that lack `truncated: true` (e.g. cached
      // or synthetic `{ day: today, 00:00 } -> { day: today, 02:00 }`): if periods say OPEN
      // and yesterday's description confirms an active overnight tail while today's own
      // shift has not opened yet (including when today is "Closed"), preserve Open + tail.
      if (
        periodEval.isOpenNow &&
        descOpenToday !== true &&
        descTailCloseMin !== null
      ) {
        return {
          isOpenNow: true,
          todayHours: formatTodayHoursWithOvernightTail(
            periodTodayHours,
            descTailCloseMin,
            local.minutesOfDay,
          ),
          isOvernightTail: true,
        };
      }

      // Zero-contradiction guard: if today's hours explicitly say "Closed"
      // and we are NOT in yesterday's overnight tail, status MUST be false.
      if (periodTodayHours && isClosedText(periodTodayHours)) {
        return {
          isOpenNow: false,
          todayHours: 'Closed',
          isOvernightTail: false,
        };
      }

      // Defense-in-depth zero-contradiction guard: if rawTodayFromDescriptions parses
      // completely to concrete intervals and disagrees with periodEval.isOpenNow
      // (e.g. mismatched holiday descriptions paired with regular periods directly),
      // reconcile status to match the displayed hours string (including yesterday's tail).
      if (
        rawTodayFromDescriptions &&
        descParsed?.allSegmentsParsed &&
        descParsed.schedule.kind === 'intervals'
      ) {
        const descOpen = descOpenToday === true || descTailCloseMin !== null;
        const is2359InclusiveEdge =
          periodEval.isOpenNow &&
          local.hour === 23 &&
          local.minute === 59 &&
          descParsed.schedule.intervals.some(
            (iv) => iv.endMin === MINUTES_PER_DAY - 1,
          );
        if (!is2359InclusiveEdge && descOpen !== periodEval.isOpenNow) {
          if (descOpen && descOpenToday !== true && descTailCloseMin !== null) {
            return {
              isOpenNow: true,
              todayHours: formatTodayHoursWithOvernightTail(
                rawTodayFromDescriptions,
                descTailCloseMin,
                local.minutesOfDay,
              ),
              isOvernightTail: true,
            };
          }
          return {
            isOpenNow: descOpen,
            todayHours: normalizeHoursWhitespace(rawTodayFromDescriptions),
            isOvernightTail: false,
          };
        }
      }

      return {
        isOpenNow: periodEval.isOpenNow,
        todayHours: periodTodayHours
          ? normalizeHoursWhitespace(periodTodayHours)
          : null,
        isOvernightTail: false,
      };
    }
  }

  // Priority 2: weekdayDescriptions (today + yesterday for overnight wraparound)
  if (rawTodayFromDescriptions !== null) {
    const todaySchedule = parseHoursDaySchedule(rawTodayFromDescriptions);
    const yesterdaySchedule = parseHoursDaySchedule(rawYesterdayFromDescriptions);
    const tailCloseMin = findYesterdayOvernightTailCloseMin(
      yesterdaySchedule,
      local.minutesOfDay,
    );

    if (todaySchedule.kind === 'open_24h') {
      return {
        isOpenNow: true,
        todayHours: 'Open 24 hours',
        isOvernightTail: false,
      };
    }

    const openToday = isOpenInScheduleToday(todaySchedule, local.minutesOfDay, false);

    if (openToday === true) {
      return {
        isOpenNow: true,
        todayHours: normalizeHoursWhitespace(rawTodayFromDescriptions),
        isOvernightTail: false,
      };
    }

    if (tailCloseMin !== null) {
      return {
        isOpenNow: true,
        todayHours: formatTodayHoursWithOvernightTail(
          rawTodayFromDescriptions,
          tailCloseMin,
          local.minutesOfDay,
        ),
        isOvernightTail: true,
      };
    }

    if (todaySchedule.kind === 'closed') {
      return {
        isOpenNow: false,
        todayHours: 'Closed',
        isOvernightTail: false,
      };
    }

    if (openToday !== null) {
      return {
        isOpenNow: openToday,
        todayHours: normalizeHoursWhitespace(rawTodayFromDescriptions),
        isOvernightTail: false,
      };
    }
  }

  // Priority 3: fallbackTodayHours parsed against local venue clock
  if (normalizedFallbackToday) {
    const fallbackSchedule = parseHoursDaySchedule(normalizedFallbackToday);
    if (fallbackSchedule.kind === 'open_24h') {
      return {
        isOpenNow: true,
        todayHours: 'Open 24 hours',
        isOvernightTail: false,
      };
    }
    if (fallbackSchedule.kind === 'closed') {
      return {
        isOpenNow: false,
        todayHours: 'Closed',
        isOvernightTail: false,
      };
    }
    const openFromFallback = isOpenInScheduleToday(
      fallbackSchedule,
      local.minutesOfDay,
      input.fallbackOpenNow !== false,
    );
    if (openFromFallback !== null) {
      return {
        isOpenNow: openFromFallback,
        todayHours: normalizeHoursWhitespace(normalizedFallbackToday),
        isOvernightTail: false,
      };
    }
  }

  return {
    isOpenNow:
      typeof input.fallbackOpenNow === 'boolean' ? input.fallbackOpenNow : null,
    todayHours: todayHours ? normalizeHoursWhitespace(todayHours) : null,
    isOvernightTail: false,
  };
}

/**
 * Convenience helper to evaluate a single `todayHours` string at `nowMs` in the venue timezone.
 */
export function parseTodayHoursStatus(
  todayHours: string | null | undefined,
  nowMs: number = Date.now(),
  options: {
    utcOffsetMinutes?: number | null;
    lat?: number | null;
    lng?: number | null;
  } = {},
): boolean | null {
  if (!todayHours) return null;
  const schedule = parseHoursDaySchedule(todayHours);
  if (schedule.kind === 'unparseable') return null;
  const local = getVenueLocalClock({
    nowMs,
    utcOffsetMinutes: options.utcOffsetMinutes,
    lat: options.lat,
    lng: options.lng,
  });
  return isOpenInScheduleToday(schedule, local.minutesOfDay, true);
}

function stripExpiredUntilSegments(hoursText: string): string | null {
  const segments = hoursText
    .split(/\s*[,;]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segments.some((s) => UNTIL_SEGMENT_RE.test(s))) {
    return hoursText;
  }
  const remaining = segments.filter((s) => !UNTIL_SEGMENT_RE.test(s));
  return remaining.length > 0 ? remaining.join(', ') : null;
}

/**
 * Frontend-friendly resolver returning consistent open status, badge label, and hours text.
 * Eliminates `"Closed Closed"` duplication, strips expired `"Until ..."` tails on stale tabs,
 * and reconciles stale cached payloads live.
 */
export function resolveRestaurantOpenState(
  restaurant: RestaurantHoursLike,
  nowMs: number = Date.now(),
): ResolvedRestaurantOpenState {
  const evaluated = evaluateOpeningHours({
    periods: restaurant.openingPeriods,
    weekdayDescriptions: restaurant.weekdayDescriptions,
    utcOffsetMinutes: restaurant.utcOffsetMinutes,
    lat: restaurant.lat,
    lng: restaurant.lng,
    fallbackOpenNow: restaurant.isOpenNow,
    fallbackTodayHours: restaurant.todayHours,
    nowMs,
  });

  let hoursText = evaluated.todayHours
    ? normalizeHoursWhitespace(evaluated.todayHours)
    : null;

  if (evaluated.isOpenNow === false && hoursText) {
    hoursText = stripExpiredUntilSegments(hoursText);
  }

  if (hoursText && isClosedText(hoursText) && !evaluated.isOvernightTail) {
    return {
      isOpenNow: false,
      statusLabel: 'Closed today',
      hoursText: null,
    };
  }

  if (hoursText && isOpen24HoursText(hoursText)) {
    return {
      isOpenNow: true,
      statusLabel: 'Open now',
      hoursText: 'Open 24 hours',
    };
  }

  const statusLabel =
    evaluated.isOpenNow === true
      ? 'Open now'
      : evaluated.isOpenNow === false
        ? 'Closed'
        : null;

  return {
    isOpenNow: evaluated.isOpenNow,
    statusLabel,
    hoursText,
  };
}
