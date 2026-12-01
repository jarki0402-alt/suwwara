import { isBetter, pickBest, searchQueries } from '../../../server/src/importer/spotifyMatch';
import type { MatchVerdict, ScoredCandidate, SpotifyTrackForMatch } from '../../../server/src/importer/spotifyMatch';
import type { SuwwaraClient, SuwwaraSong } from '../suwwara/client';
import { MAX_PLAYLIST_TRACKS } from '../types';
import type { CollectionInfo, ResolveOutcome, ResolveSink, SourceName, TrackInfo } from '../types';

/**
 * Turning a song from another service into a YouTube video: the same two searches and the same rules as Suwwara's own
 * Spotify import (server/src/importer/importWorker.ts matchTrack), so a song the app would refuse to guess is not
 * guessed here either. Searches go one at a time with a pause, since every one of them is a YouTube Music request
 * made by the backend's single shared IP.
 */

export interface SourceDeps {
  suwwara: SuwwaraClient;
  maxTrackSec: number;
}

/** A song as another service describes it, before matching. */
export interface ExternalTrack {
  title: string;
  artists: string[];
  /** 0 when unknown. */
  durationSec: number;
}

const PAUSE_BETWEEN_SEARCHES_MS = 250;
const CANDIDATES_PER_SEARCH = 10;

export const MSG = {
  notFound: 'Lagu tidak ditemukan.',
  notFoundOnYouTube: 'Lagu ini tidak ditemukan di YouTube Music.',
  noneMatched: 'Tidak ada lagu dari link ini yang ditemukan di YouTube Music.',
  unavailable: 'Suwwara sedang tidak bisa dihubungi. Coba lagi sebentar.',
  sourceDown: 'Situs musiknya tidak menjawab. Coba lagi sebentar.',
  unreadable: 'Halaman ini tidak bisa dibaca. Mungkin privat atau sudah dihapus.',
} as const;

export function fail(reason: Exclude<ResolveOutcome, { ok: true }>['reason'], message: string): ResolveOutcome {
  return { ok: false, reason, message };
}

export function tooLongMessage(maxTrackSec: number): string {
  return `Lagu ini lebih dari ${Math.round(maxTrackSec / 60)} menit, melewati batas panjang lagu.`;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Spotify's playlist rows join artists with ", "; the matcher accepts any of them, so a split too many is harmless. */
export function splitArtists(text: string): string[] {
  return text.split(/,\s+|\s+&\s+|\s+feat\.?\s+/i).map((name) => name.trim()).filter(Boolean);
}

/** null = every search failed (backend down), which is not the same as "no such song". */
export async function matchTrack(
  suwwara: SuwwaraClient,
  track: SpotifyTrackForMatch,
  signal: AbortSignal,
): Promise<{ verdict: MatchVerdict; song: SuwwaraSong | null } | null> {
  const [first, second] = searchQueries(track);
  let best: ScoredCandidate | null = null;
  let bestSong: SuwwaraSong | null = null;
  let anySucceeded = false;
  for (const [index, query] of [first, second].entries()) {
    if (signal.aborted) break;
    if (index === 1) {
      if (best?.verdict === 'yakin') break;
      await sleep(PAUSE_BETWEEN_SEARCHES_MS, signal);
    }
    let songs: SuwwaraSong[];
    try {
      songs = await suwwara.search(query, CANDIDATES_PER_SEARCH, signal);
      anySucceeded = true;
    } catch {
      continue;
    }
    const pick = pickBest(
      track,
      songs.map((song) => ({ id: song.id, title: song.title, artist: song.artist, durationSec: song.durationSec })),
    );
    if (isBetter(pick, best)) {
      best = pick;
      bestSong = songs.find((song) => song.id === pick?.candidate.id) ?? null;
    }
  }
  if (!anySucceeded) return null;
  if (!best || best.verdict === 'none' || !bestSong) return { verdict: 'none', song: null };
  return { verdict: best.verdict, song: bestSong };
}

export function songToTrack(song: SuwwaraSong, source: SourceName): TrackInfo {
  return {
    videoId: song.id,
    title: song.title,
    artist: song.artist,
    durationSec: song.durationSec || 0,
    thumbnail: song.thumbnail || '',
    source,
  };
}

/** Caps a collection's list and fills in the card's counts from what the source listed. */
export function collectionOf<T extends { durationSec: number }>(
  items: T[],
  info: Omit<CollectionInfo, 'totalTracks' | 'totalDurationSec' | 'truncated'> & { totalTracks?: number },
): { info: CollectionInfo; items: T[] } {
  const total = Math.max(info.totalTracks ?? 0, items.length);
  return {
    info: {
      ...info,
      totalTracks: total,
      totalDurationSec: items.reduce((sum, item) => sum + (item.durationSec || 0), 0),
      truncated: total > MAX_PLAYLIST_TRACKS,
    },
    items: items.slice(0, MAX_PLAYLIST_TRACKS),
  };
}

/**
 * Matches songs from another service one by one, in order, and hands each to the sink as soon as it is found, so the
 * first song can start while the rest are still being looked up. `single` = one song the user linked on purpose:
 * a 'ragu' match is fine there (they will hear at once if it is wrong), in a 90-song playlist it is not.
 */
export async function matchAndEmit(
  items: ExternalTrack[],
  options: { single: boolean; source: SourceName },
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  let matched = 0;
  let searchFailures = 0;
  let tooLong = 0;
  for (const [index, item] of items.entries()) {
    if (signal.aborted) return { ok: true };
    if (index > 0) await sleep(PAUSE_BETWEEN_SEARCHES_MS, signal);
    const artistLine = item.artists.join(', ');
    const result = await matchTrack(deps.suwwara, { name: item.title, artists: item.artists, durationSec: item.durationSec }, signal);
    const accepted = result?.song && (result.verdict === 'yakin' || (result.verdict === 'ragu' && options.single)) ? result.song : null;
    if (!result) searchFailures += 1;
    if (accepted && deps.maxTrackSec > 0 && accepted.durationSec > deps.maxTrackSec) {
      tooLong += 1;
      if (!options.single) sink.skipped({ title: item.title, artist: artistLine });
    } else if (accepted) {
      matched += 1;
      // The source's own title and artist read better than a YouTube upload's, the cover is the matched upload's.
      sink.track({
        ...songToTrack(accepted, options.source),
        title: item.title || accepted.title,
        artist: artistLine || accepted.artist,
      });
    } else if (!options.single) {
      sink.skipped({ title: item.title, artist: artistLine });
    }
    if (!options.single) sink.progress(index + 1, items.length);
  }
  if (matched > 0 || signal.aborted) return { ok: true };
  if (options.single && tooLong > 0) return fail('unreadable', tooLongMessage(deps.maxTrackSec));
  if (searchFailures === items.length && items.length > 0) return fail('unavailable', MSG.unavailable);
  return fail('not_found', options.single ? MSG.notFoundOnYouTube : MSG.noneMatched);
}
