import { describe, expect, it } from 'vitest';
import { DEFAULT_RECAP_SETTINGS, parseRecapSettings, recapWindow, shiftMonth, wibDay, type RecapSettings } from '../../server/src/metrics/recapSchedule';

// A moment by its WIB wall clock (UTC+7).
const wib = (iso: string) => Date.parse(`${iso}+07:00`);
const settings = (patch: Partial<RecapSettings> = {}): RecapSettings => ({ ...DEFAULT_RECAP_SETTINGS, ...patch });

describe('Rekap Suwwara schedule', () => {
  it('counts days and months on the WIB calendar', () => {
    expect(wibDay(wib('2027-01-01T00:30:00'))).toBe('2027-01-01');
    expect(wibDay(wib('2026-12-31T23:59:00'))).toBe('2026-12-31');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
  });

  it('by default runs over the turn of the month: the month ending, then the month just ended', () => {
    expect(recapWindow(settings(), wib('2026-12-28T10:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
    expect(recapWindow(settings(), wib('2026-12-31T23:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
    expect(recapWindow(settings(), wib('2027-01-03T10:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
    expect(recapWindow(settings(), wib('2027-02-28T10:00:00'))).toEqual({ open: true, month: '2027-02', reason: 'open' });
    expect(recapWindow(settings(), wib('2027-01-08T10:00:00'))).toMatchObject({ open: false, reason: 'day' });
    expect(recapWindow(settings(), wib('2026-12-27T10:00:00'))).toMatchObject({ open: false, reason: 'day' });
  });

  it('picks months by the month the recap is about', () => {
    const decemberOnly = settings({ months: [12] });
    expect(recapWindow(decemberOnly, wib('2027-01-05T08:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
    expect(recapWindow(decemberOnly, wib('2026-11-29T08:00:00'))).toMatchObject({ open: false, month: '2026-11', reason: 'month' });
  });

  it('follows a fixed month shown and plain day ranges', () => {
    const current = settings({ fromDay: 20, toDay: 31, showMonth: 'current' });
    expect(recapWindow(current, wib('2026-12-25T08:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
    expect(recapWindow(current, wib('2026-12-19T23:00:00'))).toMatchObject({ open: false, reason: 'day' });
    const previous = settings({ fromDay: 1, toDay: 7, showMonth: 'previous' });
    expect(recapWindow(previous, wib('2027-01-02T08:00:00'))).toEqual({ open: true, month: '2026-12', reason: 'open' });
  });

  it('is closed when off, even when forced; forced shows it outside the schedule', () => {
    expect(recapWindow(settings({ enabled: false, forceShow: true }), wib('2027-01-03T10:00:00'))).toMatchObject({ open: false, reason: 'off' });
    expect(recapWindow(settings({ months: [], forceShow: true }), wib('2026-12-15T10:00:00'))).toEqual({ open: true, month: '2026-11', reason: 'open' });
  });

  it('rejects settings that make no sense', () => {
    expect(parseRecapSettings({ ...DEFAULT_RECAP_SETTINGS, toDay: 32 })).toBeNull();
    expect(parseRecapSettings({ ...DEFAULT_RECAP_SETTINGS, showMonth: 'next' })).toBeNull();
    expect(parseRecapSettings({ ...DEFAULT_RECAP_SETTINGS, fromDay: 28, toDay: 7 })?.fromDay).toBe(28);
    expect(parseRecapSettings({ ...DEFAULT_RECAP_SETTINGS, months: [12, 1, 1, 13, 'x'] })?.months).toEqual([1, 12]);
  });
});
