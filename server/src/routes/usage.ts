import { Router } from 'express';
import { rateLimited } from '../auth/rateLimit';
import { recordSongPlay } from '../metrics/recap';
import { recordListening } from '../metrics/usage';

/**
 * A device's own count of what it played (src/stats/listeningStats.ts): seconds heard and tracks started/finished/
 * skipped, per hour and kind. Needed because a song kept on the phone plays without the server ever seeing a byte of
 * it, so bytes alone would say a heavy listener barely uses the app. Counts only, never which song.
 *
 * `songs` (since 2026-12, older apps leave it out) is the one part that does say which song: per song and hour, for
 * the listener's own Rekap Suwwara (metrics/recap.ts, routes/recap.ts). It goes nowhere else.
 */
export const usageRouter = Router();

const MAX_BUCKETS = 400;
const MAX_SONGS = 300;
const SONG_ID = /^[A-Za-z0-9_-]{6,64}$/;
// A device holds its counts while offline (up to two weeks of them) and sends them once back online.
const MAX_AGE_MS = 14 * 86_400_000;

const count = (value: unknown, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(Math.round(value), 0), max) : 0;

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');

usageRouter.post('/usage/listen', (req, res) => {
  const accountId = req.session?.accountId;
  // An admin account never plays; a phone that keeps failing to send must not be able to flood the counts either.
  if (!accountId || req.session?.role === 'admin' || rateLimited(`listen:${accountId}`, 30, 10 * 60 * 1000)) {
    res.status(204).end();
    return;
  }
  const buckets: unknown = req.body?.buckets;
  if (!Array.isArray(buckets)) {
    res.status(400).json({ error: 'Invalid report.' });
    return;
  }
  const now = Date.now();
  for (const raw of buckets.slice(0, MAX_BUCKETS)) {
    if (!raw || typeof raw !== 'object') continue;
    const bucket = raw as Record<string, unknown>;
    const hour = typeof bucket.hour === 'number' && Number.isFinite(bucket.hour) ? bucket.hour : NaN;
    const kind = bucket.kind === 'podcast' ? 'podcast' : bucket.kind === 'song' ? 'song' : null;
    // Not from the future (a phone's clock a little ahead is fine), not older than a device keeps.
    if (!kind || !(hour <= now + 3_600_000 && hour >= now - MAX_AGE_MS)) continue;
    recordListening(accountId, {
      hour,
      kind,
      // An hour holds at most 3600 seconds of listening, whatever a confused device says.
      listenSec: count(bucket.listenSec, 3600),
      started: count(bucket.started, 500),
      completed: count(bucket.completed, 500),
      skipped: count(bucket.skipped, 500),
    });
  }
  const songs: unknown = req.body?.songs;
  if (Array.isArray(songs)) {
    for (const raw of songs.slice(0, MAX_SONGS)) {
      if (!raw || typeof raw !== 'object') continue;
      const song = raw as Record<string, unknown>;
      const at = typeof song.at === 'number' && Number.isFinite(song.at) ? song.at : NaN;
      const title = text(song.title, 200);
      const artist = text(song.artist, 200);
      if (typeof song.songId !== 'string' || !SONG_ID.test(song.songId) || !title || !artist) continue;
      if (!(at <= now + 3_600_000 && at >= now - MAX_AGE_MS)) continue;
      const artistId = typeof song.artistId === 'string' && SONG_ID.test(song.artistId) ? song.artistId : null;
      const image = typeof song.image === 'string' && /^https:\/\//.test(song.image) && song.image.length <= 600 ? song.image : null;
      recordSongPlay(accountId, {
        at,
        songId: song.songId,
        title,
        artist,
        artistId,
        image,
        plays: count(song.plays, 200),
        completed: count(song.completed, 200),
        listenSec: count(song.listenSec, 3600),
      });
    }
  }
  res.status(204).end();
});
