import { sql } from '../db/client';
import { onShutdown } from '../shutdown';
import { shiftMonth, wibDay, wibMonth } from './recapSchedule';

export { shiftMonth, wibDay, wibMonth } from './recapSchedule';

/**
 * Rekap Suwwara: per account, which songs were heard on which day (WIB), from the same device reports as the listening
 * minutes (routes/usage.ts). Counted in memory and written once a minute like metrics/usage.ts, never a write per
 * report; the pending map has a hard cap (CLAUDE.md rule 1). Read back only by the account itself (routes/recap.ts).
 */
const FLUSH_INTERVAL_MS = 60_000;
const MAX_PENDING = 5000;
const KEEP_DAYS = 400;
// The month in review needs a little listening before it says anything worth a story.
const MIN_SONGS = 3;
const MIN_MINUTES = 15;

export interface SongPlayReport {
  at: number;
  songId: string;
  title: string;
  artist: string;
  artistId: string | null;
  image: string | null;
  plays: number;
  completed: number;
  listenSec: number;
}

interface PendingPlay extends Omit<SongPlayReport, 'at'> {
  accountId: string;
  day: string;
}

const pending = new Map<string, PendingPlay>();


export function recordSongPlay(accountId: string, report: SongPlayReport): void {
  const day = wibDay(report.at);
  const key = `${accountId}|${day}|${report.songId}`;
  let entry = pending.get(key);
  if (!entry) {
    if (pending.size >= MAX_PENDING) return;
    entry = { accountId, day, songId: report.songId, title: report.title, artist: report.artist, artistId: report.artistId, image: report.image, plays: 0, completed: 0, listenSec: 0 };
    pending.set(key, entry);
  }
  entry.plays += report.plays;
  entry.completed += report.completed;
  entry.listenSec += report.listenSec;
}

export async function flushRecap(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending.values()];
  pending.clear();
  for (const entry of batch) {
    try {
      await sql`
        insert into recap_plays (account_id, day, song_id, title, artist, artist_id, image, plays, completed, listen_sec)
        values (${entry.accountId}, ${entry.day}, ${entry.songId}, ${entry.title}, ${entry.artist}, ${entry.artistId}, ${entry.image},
                ${entry.plays}, ${entry.completed}, ${Math.round(entry.listenSec)})
        on conflict (account_id, day, song_id) do update
          set plays = recap_plays.plays + excluded.plays, completed = recap_plays.completed + excluded.completed,
              listen_sec = recap_plays.listen_sec + excluded.listen_sec,
              title = excluded.title, artist = excluded.artist,
              artist_id = coalesce(excluded.artist_id, recap_plays.artist_id), image = coalesce(excluded.image, recap_plays.image)
      `;
    } catch {
      // A deleted account (foreign key) or a database hiccup: one row of one minute, per row so the rest still land.
    }
  }
}

async function pruneRecap(): Promise<void> {
  try {
    await sql`delete from recap_plays where day < current_date - ${KEEP_DAYS}::int`;
  } catch {
    // best-effort
  }
}

setInterval(() => void flushRecap(), FLUSH_INTERVAL_MS).unref();
setInterval(() => void pruneRecap(), 24 * 60 * 60 * 1000).unref();
onShutdown(flushRecap);

// ---------------------------------------------------------------------------------------------------------------------
// Reading a month back.

export interface RecapSong {
  id: string;
  title: string;
  artist: string;
  image: string | null;
  plays: number;
  minutes: number;
}

export interface RecapArtist {
  id: string | null;
  name: string;
  image: string | null;
  plays: number;
  minutes: number;
}

export interface Recap {
  month: string;
  inProgress: boolean;
  ready: boolean;
  minutes: number;
  podcastMinutes: number;
  plays: number;
  completed: number;
  songCount: number;
  artistCount: number;
  topSongs: RecapSong[];
  topArtists: RecapArtist[];
  /** Song minutes per hour of the day (WIB), 24 entries; all zeros when the hourly counts are gone (over 90 days). */
  hours: number[];
  activeDays: number;
  daysInMonth: number;
  longestStreak: number;
  topDay: { day: string; minutes: number } | null;
}


const minutes = (seconds: number | string | null): number => Math.round(Number(seconds ?? 0) / 60);

function longestRun(days: string[]): number {
  let best = 0;
  let run = 0;
  let previous = 0;
  for (const day of [...days].sort()) {
    const time = Date.parse(`${day}T00:00:00Z`);
    run = previous && time - previous === 86_400_000 ? run + 1 : 1;
    best = Math.max(best, run);
    previous = time;
  }
  return best;
}

export async function recapFor(accountId: string, month: string, now = Date.now()): Promise<Recap> {
  const first = `${month}-01`;
  const next = `${shiftMonth(month, 1)}-01`;
  // Flushed first so what was reported a moment ago is in: the story is usually opened right after listening.
  await flushRecap();

  const [totals] = await sql<{ plays: string | null; completed: string | null; listen_sec: string | null; songs: string; artists: string }[]>`
    select sum(plays) as plays, sum(completed) as completed, sum(listen_sec) as listen_sec,
           count(distinct song_id) as songs, count(distinct coalesce(artist_id, lower(artist))) as artists
    from recap_plays where account_id = ${accountId} and day >= ${first} and day < ${next}
  `;
  const topSongs = await sql<{ song_id: string; title: string; artist: string; image: string | null; plays: string; listen_sec: string }[]>`
    select song_id, max(title) as title, max(artist) as artist, max(image) as image, sum(plays) as plays, sum(listen_sec) as listen_sec
    from recap_plays where account_id = ${accountId} and day >= ${first} and day < ${next}
    group by song_id
    order by sum(plays) desc, sum(listen_sec) desc
    limit 5
  `;
  const topArtists = await sql<{ artist_id: string | null; name: string; image: string | null; plays: string; listen_sec: string }[]>`
    select max(artist_id) as artist_id, max(artist) as name,
           (array_agg(image order by plays desc) filter (where image is not null))[1] as image,
           sum(plays) as plays, sum(listen_sec) as listen_sec
    from recap_plays where account_id = ${accountId} and day >= ${first} and day < ${next}
    group by coalesce(artist_id, lower(artist))
    order by sum(listen_sec) desc, sum(plays) desc
    limit 5
  `;
  const days = await sql<{ day: string; listen_sec: string }[]>`
    select to_char(day, 'YYYY-MM-DD') as day, sum(listen_sec) as listen_sec
    from recap_plays where account_id = ${accountId} and day >= ${first} and day < ${next}
    group by day
  `;
  // The established per-hour minutes (counted since before the recap existed, kept 90 days): the hour-of-day chart,
  // and the month's total when it is the larger count (the first days of December 2026 predate per-song counting).
  const hourly = await sql<{ h: number; kind: string; listen_sec: string }[]>`
    select extract(hour from hour at time zone 'Asia/Jakarta')::int as h, kind, sum(listen_sec) as listen_sec
    from usage_hourly
    where account_id = ${accountId} and kind in ('song', 'podcast')
      and hour >= (${first}::date)::timestamp at time zone 'Asia/Jakarta'
      and hour < (${next}::date)::timestamp at time zone 'Asia/Jakarta'
    group by 1, 2
  `;
  // The same minutes per WIB day: days listened, the streak and the biggest day count from the 1st of the month too,
  // not only from when per-song counting started. Per day, the larger of the two counts wins.
  const hourlyDays = await sql<{ day: string; listen_sec: string }[]>`
    select to_char((hour at time zone 'Asia/Jakarta')::date, 'YYYY-MM-DD') as day, sum(listen_sec) as listen_sec
    from usage_hourly
    where account_id = ${accountId} and kind = 'song'
      and hour >= (${first}::date)::timestamp at time zone 'Asia/Jakarta'
      and hour < (${next}::date)::timestamp at time zone 'Asia/Jakarta'
    group by 1
  `;

  const hours = Array.from({ length: 24 }, () => 0);
  let hourlySongSec = 0;
  let podcastSec = 0;
  for (const row of hourly) {
    const seconds = Number(row.listen_sec);
    if (row.kind === 'podcast') podcastSec += seconds;
    else {
      hourlySongSec += seconds;
      hours[row.h] += seconds / 60;
    }
  }

  const recapSec = Number(totals?.listen_sec ?? 0);
  const songCount = Number(totals?.songs ?? 0);
  const totalMinutes = minutes(Math.max(recapSec, hourlySongSec));
  const perDay = new Map<string, number>();
  for (const row of [...days, ...hourlyDays]) perDay.set(row.day, Math.max(perDay.get(row.day) ?? 0, Number(row.listen_sec)));
  const activeDays = [...perDay].filter(([, seconds]) => seconds >= 60).map(([day]) => day);
  const busiest = [...perDay].reduce<[string, number] | null>((best, entry) => (!best || entry[1] > best[1] ? entry : best), null);
  const [year, monthIndex] = month.split('-').map(Number);

  return {
    month,
    inProgress: month === wibMonth(now),
    ready: songCount >= MIN_SONGS && totalMinutes >= MIN_MINUTES,
    minutes: totalMinutes,
    podcastMinutes: minutes(podcastSec),
    plays: Number(totals?.plays ?? 0),
    completed: Number(totals?.completed ?? 0),
    songCount,
    artistCount: Number(totals?.artists ?? 0),
    topSongs: topSongs.map((row) => ({ id: row.song_id, title: row.title, artist: row.artist, image: row.image, plays: Number(row.plays), minutes: minutes(row.listen_sec) })),
    topArtists: topArtists.map((row) => ({ id: row.artist_id, name: row.name, image: row.image, plays: Number(row.plays), minutes: minutes(row.listen_sec) })),
    hours: hours.map((value) => Math.round(value)),
    activeDays: activeDays.length,
    daysInMonth: new Date(Date.UTC(year, monthIndex, 0)).getUTCDate(),
    longestStreak: longestRun(activeDays),
    topDay: busiest && busiest[1] >= 60 ? { day: busiest[0], minutes: minutes(busiest[1]) } : null,
  };
}
