import type { SuwwaraClient, SuwwaraSong } from '../suwwara/client';
import { log } from '../log';
import type { Track } from '../types';

/**
 * /bebas: keeps the queue going with songs "in the same vein" from Suwwara's /api/similar (YT Music's up-next radio).
 * The rules live in pure functions below so they can be tested without Discord or the network.
 */

export const PLAYED_COOLDOWN_MS = 3 * 60 * 60 * 1000;
const MAX_HISTORY_ENTRIES = 500;
export const SEED_COUNT = 3;
/** Autoplay tops the queue up when fewer than this many songs are waiting. */
export const REFILL_BELOW = 2;
const PICKS_PER_REFILL = 3;

/**
 * "Same song, other version" key: lowercased, without bracketed tags ("(Official Video)", "[Live]"), feat. credits,
 * "- Remastered 2011" style suffixes, and only the first credited artist.
 */
export function songKey(title: string, artist: string): string {
  const cleanTitle = title
    .toLowerCase()
    .replace(/[([{【][^)\]}】]*[)\]}】]/g, ' ')
    .replace(/\s(feat\.?|ft\.?|featuring)\s.*$/, ' ')
    .replace(/\s[-|]\s.*$/, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const firstArtist = (artist.toLowerCase().split(/,|&|\sx\s|\sfeat\.?\s|\sft\.?\s|\sand\s/)[0] ?? '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return `${cleanTitle}|${firstArtist}`;
}

/**
 * What this guild heard recently. Hard-capped (CLAUDE.md rule #1): the oldest entries go first, so a guild that plays
 * all day cannot grow it past MAX_HISTORY_ENTRIES.
 */
export class PlayHistory {
  private readonly byId = new Map<string, number>();
  private readonly byKey = new Map<string, number>();

  constructor(private readonly cap = MAX_HISTORY_ENTRIES) {}

  markPlayed(track: { videoId: string; title: string; artist: string }, now = Date.now()): void {
    remember(this.byId, track.videoId, now, this.cap);
    remember(this.byKey, songKey(track.title, track.artist), now, this.cap);
  }

  playedRecently(videoId: string, now = Date.now()): boolean {
    return fresh(this.byId.get(videoId), now);
  }

  keyPlayedRecently(key: string, now = Date.now()): boolean {
    return fresh(this.byKey.get(key), now);
  }

  get size(): number {
    return this.byId.size;
  }
}

function fresh(at: number | undefined, now: number): boolean {
  return at !== undefined && now - at < PLAYED_COOLDOWN_MS;
}

function remember(map: Map<string, number>, key: string, now: number, cap: number): void {
  map.delete(key); // re-insert so Map order stays oldest-first
  map.set(key, now);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * The seed for this refill: rotates over the last SEED_COUNT human requests (newest first). Autoplay picks are never
 * seeds, otherwise the genre drifts one hop per song (dangdut → koplo → pop Jawa → pop ...).
 */
export function pickSeed(humanTracks: readonly Track[], turn: number): Track | null {
  const seeds = humanTracks.filter((t) => t.requestedBy !== null).slice(-SEED_COUNT).reverse();
  if (seeds.length === 0) return null;
  return seeds[((turn % seeds.length) + seeds.length) % seeds.length] ?? null;
}

/** Keeps only candidates worth playing next, in the order /similar gave them. */
export function filterCandidates(
  candidates: readonly SuwwaraSong[],
  ctx: { history: PlayHistory; queued: readonly Track[]; current: Track | null; maxTrackSec: number; now?: number },
): Track[] {
  const now = ctx.now ?? Date.now();
  const around = ctx.current ? [ctx.current, ...ctx.queued] : [...ctx.queued];
  const takenIds = new Set(around.map((t) => t.videoId));
  const takenKeys = new Set(around.map((t) => songKey(t.title, t.artist)));
  const picked: Track[] = [];
  for (const song of candidates) {
    if (!song.id || takenIds.has(song.id)) continue;
    if (!(song.durationSec > 0) || song.durationSec > ctx.maxTrackSec) continue;
    if (ctx.history.playedRecently(song.id, now)) continue;
    const key = songKey(song.title, song.artist);
    if (takenKeys.has(key) || ctx.history.keyPlayedRecently(key, now)) continue;
    takenIds.add(song.id);
    takenKeys.add(key);
    picked.push({
      videoId: song.id,
      title: song.title,
      artist: song.artist,
      durationSec: song.durationSec,
      thumbnail: song.thumbnail ?? '',
      source: 'ytmusic',
      requestedBy: null,
      batchId: null,
    });
  }
  return picked;
}

/** Per-guild autoplay state: the human seeds and the rotation turn. */
export class Autoplay {
  private readonly humanTracks: Track[] = [];
  private turn = 0;
  private inFlight = false;

  constructor(
    private readonly suwwara: SuwwaraClient,
    private readonly history: PlayHistory,
    private readonly maxTrackSec: number,
  ) {}

  /** A human asked for this song: it becomes the newest seed, which is how a new request "resets" the seeds. */
  noteHuman(track: Track): void {
    if (track.requestedBy === null) return;
    this.humanTracks.push(track);
    if (this.humanTracks.length > SEED_COUNT) this.humanTracks.splice(0, this.humanTracks.length - SEED_COUNT);
    this.turn = 0;
  }

  /** The current seed (for "patokan" in the queue card). */
  seed(): Track | null {
    return pickSeed(this.humanTracks, this.turn);
  }

  /** Fetches picks when the queue runs low. Never throws; returns [] when there is nothing to add or a refill is running. */
  async refill(state: { queued: readonly Track[]; current: Track | null }): Promise<Track[]> {
    if (this.inFlight || state.queued.length >= REFILL_BELOW) return [];
    const seed = pickSeed(this.humanTracks, this.turn);
    if (!seed) return [];
    this.inFlight = true;
    this.turn += 1;
    try {
      const songs = await this.suwwara.similar(seed.videoId, 20);
      return filterCandidates(songs, { history: this.history, queued: state.queued, current: state.current, maxTrackSec: this.maxTrackSec }).slice(
        0,
        PICKS_PER_REFILL,
      );
    } catch (error) {
      log.warn('bebas', `similar ${seed.videoId} gagal`, error);
      return [];
    } finally {
      this.inFlight = false;
    }
  }
}
