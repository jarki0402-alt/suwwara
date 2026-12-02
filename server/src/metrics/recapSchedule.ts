/**
 * Rekap Suwwara's calendar rules, pure (no database), so they are testable on their own: WIB days and months, and
 * whether the admin's schedule (recapSettings.ts) has the recap on offer at a given moment.
 */
const WIB_OFFSET_MS = 7 * 3_600_000;

/** The WIB calendar day of `at`, as YYYY-MM-DD. */
export const wibDay = (at: number): string => new Date(at + WIB_OFFSET_MS).toISOString().slice(0, 10);

/** "2026-12" for the WIB month `at` falls in. */
export const wibMonth = (at: number): string => wibDay(at).slice(0, 7);

export function shiftMonth(month: string, by: number): string {
  const [year, monthIndex] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, monthIndex - 1 + by, 1));
  return date.toISOString().slice(0, 7);
}

export type RecapShowMonth = 'auto' | 'previous' | 'current';

export interface RecapSettings {
  enabled: boolean;
  /** Which months' recaps are shown (1-12): the month the recap is ABOUT, not the month it shows in. */
  months: number[];
  /**
   * Days of the month the banner shows on, inclusive. `fromDay` past `toDay` runs over the end of the month: 28 to 7
   * is the 28th to the month's last day, then the 1st to the 7th of the next.
   */
  fromDay: number;
  toDay: number;
  /**
   * 'auto': the month ending (the days past the end of the month in a run like 28 to 7, or from the 15th on) or just
   * ended (the days after it); 'previous': always the month just ended (complete); 'current': always the month so far.
   */
  showMonth: RecapShowMonth;
  /** Up now for everyone, outside the schedule, until turned off. */
  forceShow: boolean;
}

// From the 28th (every month has one, February too) to the 7th: around the turn of each month, the month ending,
// then the month just ended.
export const DEFAULT_RECAP_SETTINGS: RecapSettings = {
  enabled: true,
  months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  fromDay: 28,
  toDay: 7,
  showMonth: 'auto',
  forceShow: false,
};

/** Checks and normalises what the console sent; null when it makes no sense. */
export function parseRecapSettings(input: unknown): RecapSettings | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const day = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 31 ? value : null);
  const fromDay = day(raw.fromDay);
  const toDay = day(raw.toDay);
  if (typeof raw.enabled !== 'boolean' || typeof raw.forceShow !== 'boolean' || fromDay === null || toDay === null) return null;
  if (raw.showMonth !== 'auto' && raw.showMonth !== 'previous' && raw.showMonth !== 'current') return null;
  if (!Array.isArray(raw.months)) return null;
  const months = [...new Set(raw.months.filter((m): m is number => typeof m === 'number' && Number.isInteger(m) && m >= 1 && m <= 12))].sort((a, b) => a - b);
  return { enabled: raw.enabled, months, fromDay, toDay, showMonth: raw.showMonth, forceShow: raw.forceShow };
}

export interface RecapWindow {
  /** Offered to listeners right now. */
  open: boolean;
  /** The month the banner offers (when open), or would offer. */
  month: string;
  /** Why it is closed, for the console. */
  reason: 'open' | 'off' | 'month' | 'day';
}

/** Pure: whether the recap is on offer at `now` (WIB calendar), and for which month. */
export function recapWindow(settings: RecapSettings, now = Date.now()): RecapWindow {
  const thisMonth = wibMonth(now);
  const day = Number(wibDay(now).slice(8));
  const wraps = settings.fromDay > settings.toDay;
  const inDays = wraps ? day >= settings.fromDay || day <= settings.toDay : day >= settings.fromDay && day <= settings.toDay;
  const ending = wraps ? day >= settings.fromDay : day >= 15;
  const current = settings.showMonth === 'current' || (settings.showMonth === 'auto' && ending);
  const month = current ? thisMonth : shiftMonth(thisMonth, -1);
  if (!settings.enabled) return { open: false, month, reason: 'off' };
  if (settings.forceShow) return { open: true, month, reason: 'open' };
  if (!inDays) return { open: false, month, reason: 'day' };
  if (!settings.months.includes(Number(month.slice(5)))) return { open: false, month, reason: 'month' };
  return { open: true, month, reason: 'open' };
}
