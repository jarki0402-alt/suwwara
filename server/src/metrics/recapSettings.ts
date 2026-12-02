import { sql } from '../db/client';
import { DEFAULT_RECAP_SETTINGS, type RecapSettings } from './recapSchedule';

export { parseRecapSettings, recapWindow, type RecapSettings, type RecapWindow } from './recapSchedule';

/**
 * When Rekap Suwwara is offered, set by the admin (routes/recap.ts, admin console → Rekap). One row, read once and kept
 * in memory (it changes only from the console, which goes through saveRecapSettings). Listening keeps being counted
 * whatever this says, so a month switched back on is complete.
 */
let cached: RecapSettings | null = null;

export async function recapSettings(): Promise<RecapSettings> {
  if (cached) return cached;
  try {
    const [row] = await sql<{ enabled: boolean; months: number[]; from_day: number; to_day: number; show_month: string; force_show: boolean }[]>`
      select enabled, months, from_day, to_day, show_month, force_show from recap_settings where id = 1
    `;
    cached = row
      ? {
          enabled: row.enabled,
          months: row.months.map(Number),
          fromDay: row.from_day,
          toDay: row.to_day,
          showMonth: row.show_month === 'current' || row.show_month === 'previous' ? row.show_month : 'auto',
          forceShow: row.force_show,
        }
      : DEFAULT_RECAP_SETTINGS;
  } catch {
    // Not cached: the next request asks the database again.
    return DEFAULT_RECAP_SETTINGS;
  }
  return cached;
}

export async function saveRecapSettings(settings: RecapSettings): Promise<void> {
  await sql`
    insert into recap_settings (id, enabled, months, from_day, to_day, show_month, force_show, updated_at)
    values (1, ${settings.enabled}, ${sql.array(settings.months)}::smallint[], ${settings.fromDay}, ${settings.toDay}, ${settings.showMonth}, ${settings.forceShow}, now())
    on conflict (id) do update set enabled = excluded.enabled, months = excluded.months, from_day = excluded.from_day,
      to_day = excluded.to_day, show_month = excluded.show_month, force_show = excluded.force_show, updated_at = now()
  `;
  cached = settings;
}
