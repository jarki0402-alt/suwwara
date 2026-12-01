/**
 * Shapes shared by every part of the bot (sources → player → Discord UI). Kept in one file so the three parts can be
 * written separately against the same contract.
 */

/** Where a link came from, for the card's "dari ..." line and its accent colour. `search` = typed words, no link. */
export type SourceName = 'youtube' | 'ytmusic' | 'spotify' | 'apple' | 'deezer' | 'soundcloud' | 'other' | 'search';

/** One playable song: always a YouTube video id in the end, whatever link it started as. */
export interface TrackInfo {
  videoId: string;
  title: string;
  artist: string;
  /** 0 when unknown. */
  durationSec: number;
  /** Cover art URL (https), '' when none. */
  thumbnail: string;
  source: SourceName;
}

export interface Track extends TrackInfo {
  /** Discord user id of whoever asked for it; null = added by /bebas (autoplay). */
  requestedBy: string | null;
  /** Set when the track came in with a playlist/album, so "Batalkan playlist" can take that batch back out. */
  batchId: string | null;
}

/** A playlist, album or artist link: what the "Playlist ditambahkan" card shows. */
export interface CollectionInfo {
  kind: 'playlist' | 'album' | 'artist' | 'mix';
  name: string;
  /** Playlist owner / album artist, null when the source does not say. */
  owner: string | null;
  cover: string;
  source: SourceName;
  /** Tracks the source listed (before the cap and before matching). */
  totalTracks: number;
  /** Sum of the listed tracks' durations, 0 when unknown. */
  totalDurationSec: number;
  /** True when the source had more than MAX_PLAYLIST_TRACKS and the rest were left out. */
  truncated: boolean;
  /** Link back to the original, for the card title. */
  url: string;
}

export interface SkippedTrack {
  title: string;
  artist: string;
}

/**
 * How a link/search reports what it found, as it finds it: a playlist's first song can start playing while the other
 * 86 are still being matched to YouTube Music.
 */
export interface ResolveSink {
  /** Called once, before any track, when the input is a playlist/album/artist. */
  collection(info: CollectionInfo): void;
  /** One matched song, in the source's order. */
  track(track: TrackInfo): void;
  /** A song that could not be matched confidently (never played as a guess). */
  skipped(track: SkippedTrack): void;
  /** Matching progress for a collection: `done` of `total` looked at. */
  progress(done: number, total: number): void;
}

export type ResolveFailure =
  /** A link from a site the bot does not read (or not https). */
  | 'unsupported_link'
  /** A recognised site, but this kind of page is not readable (e.g. a private playlist). */
  | 'unreadable'
  | 'not_found'
  /** The source or the Suwwara backend did not answer. */
  | 'unavailable';

export type ResolveOutcome = { ok: true } | { ok: false; reason: ResolveFailure; message: string };

/** Limits from the PRD (Rencana detail: Bot Discord). Config can lower the per-track one. */
export const MAX_PLAYLIST_TRACKS = 100;
export const MAX_QUEUE_TRACKS = 300;
