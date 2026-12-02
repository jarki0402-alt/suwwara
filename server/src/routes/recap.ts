import { Router } from 'express';
import { sql } from '../db/client';
import { requireAdmin } from '../auth/sessions';
import { recapFor, type Recap } from '../metrics/recap';
import { parseRecapSettings, recapSettings, recapWindow, saveRecapSettings } from '../metrics/recapSettings';
import { BoundedTtlCache } from '../youtube/boundedCache';
import { searchArtists } from '../youtube/search';

/**
 * Rekap Suwwara: the signed-in account's own month in review (src/recap/). Only ever its own rows; the admin sets WHEN
 * it is offered (metrics/recapSettings.ts) and sees how many listeners have one ready, never what anyone played.
 * - GET /recap          the month on offer now (null outside the admin's schedule), plus earlier months to look back at.
 * - GET /recap/:month   one month, "YYYY-MM", no later than the one on offer, and only while the recap is on offer.
 * - GET/PUT /admin/recap  the schedule, and its state today.
 */
export const recapRouter = Router();

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

// The top artists' own portraits (a song cover otherwise stands in): one artist search each, kept a week. Bounded
// (CLAUDE.md rule 1); an empty string remembers "no portrait found".
const portraits = new BoundedTtlCache<string>(500, 7 * 24 * 60 * 60 * 1000);
// The story waits for portraits at most this long; whatever is not back by then keeps its cover.
const PORTRAIT_WAIT_MS = 4000;

function portraitFor(artistId: string | null, name: string): Promise<string> {
  return portraits.getOrLoad(artistId ?? name.toLowerCase(), async () => {
    const hits = await searchArtists(name, 5);
    const hit = hits.find((artist) => artist.artistId === artistId) ?? hits.find((artist) => artist.name.toLowerCase() === name.toLowerCase());
    // YouTube's avatar URLs carry their size; ask for one big enough for the story's hero circle.
    return hit?.thumbnail ? hit.thumbnail.replace(/=w\d+-h\d+/, '=w544-h544') : '';
  });
}

async function withPortraits(recap: Recap): Promise<Recap> {
  const lookups = recap.topArtists.map((artist) => portraitFor(artist.id, artist.name).catch(() => ''));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PORTRAIT_WAIT_MS);
    timer.unref();
  });
  const found = await Promise.all(lookups.map((lookup) => Promise.race([lookup, deadline])));
  clearTimeout(timer);
  return { ...recap, topArtists: recap.topArtists.map((artist, index) => ({ ...artist, image: found[index] || artist.image })) };
}

/** Months with listening in them, up to (and including) `upTo`, newest first. */
async function monthsWithData(accountId: string, upTo: string): Promise<string[]> {
  const rows = await sql<{ month: string }[]>`
    select distinct to_char(day, 'YYYY-MM') as month from recap_plays
    where account_id = ${accountId} and day >= current_date - 400
    order by 1 desc
  `;
  return rows.map((row) => row.month).filter((month) => month <= upTo);
}

recapRouter.get('/recap', async (req, res) => {
  const accountId = req.session?.accountId;
  if (!accountId || req.session?.role === 'admin') {
    res.status(403).json({ error: 'No recap for this account.' });
    return;
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    const window = recapWindow(await recapSettings());
    if (!window.open) {
      res.json({ recap: null, months: [] });
      return;
    }
    const recap = await recapFor(accountId, window.month);
    res.json({ recap: recap.ready ? await withPortraits(recap) : recap, months: await monthsWithData(accountId, window.month) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to build the recap.', message: (error as Error).message });
  }
});

recapRouter.get('/recap/:month', async (req, res) => {
  const accountId = req.session?.accountId;
  const { month } = req.params;
  if (!accountId || req.session?.role === 'admin') {
    res.status(403).json({ error: 'No recap for this account.' });
    return;
  }
  try {
    const window = recapWindow(await recapSettings());
    if (!window.open) {
      res.status(403).json({ error: 'The recap is not on offer now.' });
      return;
    }
    if (!MONTH.test(month) || month > window.month) {
      res.status(400).json({ error: 'Invalid month.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const recap = await recapFor(accountId, month);
    res.json({ recap: recap.ready ? await withPortraits(recap) : recap, months: await monthsWithData(accountId, window.month) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to build the recap.', message: (error as Error).message });
  }
});

/** The schedule and what it means today: open or not, which month, how many listeners have a recap ready for it. */
async function adminState() {
  const settings = await recapSettings();
  const window = recapWindow(settings);
  const first = `${window.month}-01`;
  const [counts] = await sql<{ listeners: string; ready: string }[]>`
    select count(*) as listeners, count(*) filter (where songs >= 3 and listen_sec >= 900) as ready
    from (
      select account_id, count(distinct song_id) as songs, sum(listen_sec) as listen_sec
      from recap_plays where day >= ${first}::date and day < (${first}::date + interval '1 month')
      group by account_id
    ) per_account
  `;
  return { settings, window, listeners: Number(counts?.listeners ?? 0), ready: Number(counts?.ready ?? 0) };
}

recapRouter.get('/admin/recap', requireAdmin, async (_req, res) => {
  try {
    res.json(await adminState());
  } catch (error) {
    res.status(500).json({ error: 'Failed to load the recap settings.', message: (error as Error).message });
  }
});

recapRouter.put('/admin/recap', requireAdmin, async (req, res) => {
  const settings = parseRecapSettings(req.body);
  if (!settings) {
    res.status(400).json({ error: 'Invalid settings.', message: 'Pengaturan tidak valid: tanggal harus 1 sampai 31.' });
    return;
  }
  try {
    await saveRecapSettings(settings);
    res.json(await adminState());
  } catch (error) {
    res.status(500).json({ error: 'Failed to save the recap settings.', message: (error as Error).message });
  }
});
