import { BROWSER_UA, getText, HttpError } from '../http';
import { log } from '../log';
import type { SuwwaraSong } from '../suwwara/client';
import type { ResolveOutcome, ResolveSink } from '../types';
import { collectionOf, fail, matchAndEmit, MSG, songToTrack, splitArtists } from './match';
import type { ExternalTrack, SourceDeps } from './match';

/**
 * Spotify without an API key: the embed player page carries the whole track/playlist as Next.js page data. The Web
 * API would need app credentials (and since 2024 refuses editorial playlists to new apps anyway); the embed does not.
 */

export type SpotifyKind = 'track' | 'album' | 'playlist' | 'artist';

interface ImageSource {
  url?: string;
}

export interface SpotifyEntity {
  name?: string;
  title?: string;
  subtitle?: string;
  duration?: number;
  artists?: Array<{ name?: string }>;
  coverArt?: { sources?: ImageSource[] };
  visualIdentity?: { image?: ImageSource[] };
  trackList?: Array<{ title?: string; subtitle?: string; duration?: number; uri?: string; isPlayable?: boolean }>;
}

const NEXT_DATA = /<script[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

/** The entity inside the embed page, or null when the page is not the shape this code knows. */
export function parseSpotifyEmbed(html: string): SpotifyEntity | null {
  const match = html.match(NEXT_DATA);
  if (!match?.[1]) return null;
  try {
    const data = JSON.parse(match[1]) as { props?: { pageProps?: { state?: { data?: { entity?: SpotifyEntity } } } } };
    const entity = data.props?.pageProps?.state?.data?.entity;
    return entity && typeof entity === 'object' ? entity : null;
  } catch {
    return null;
  }
}

/** The songs an entity lists, in Spotify's order. A track entity is a list of one. */
export function spotifyTracks(entity: SpotifyEntity, kind: SpotifyKind): ExternalTrack[] {
  if (kind === 'track') {
    const title = entity.name ?? entity.title ?? '';
    if (!title) return [];
    const artists = (entity.artists ?? []).map((artist) => artist.name ?? '').filter(Boolean);
    return [{ title, artists, durationSec: Math.round((entity.duration ?? 0) / 1000) }];
  }
  return (entity.trackList ?? [])
    .filter((row) => row.title && row.isPlayable !== false && !row.uri?.startsWith('spotify:episode:'))
    .map((row) => ({
      title: row.title as string,
      artists: splitArtists(row.subtitle ?? ''),
      durationSec: Math.round((row.duration ?? 0) / 1000),
    }));
}

export function spotifyCover(entity: SpotifyEntity): string {
  const url = entity.coverArt?.sources?.[0]?.url ?? entity.visualIdentity?.image?.[0]?.url ?? '';
  return url.startsWith('https://') ? url : '';
}

export async function resolveSpotify(
  kind: SpotifyKind,
  id: string,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  let entity: SpotifyEntity | null;
  try {
    const html = await getText(`https://open.spotify.com/embed/${kind}/${id}`, { signal, headers: { 'user-agent': BROWSER_UA } });
    entity = parseSpotifyEmbed(html);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 400)) return fail('unreadable', MSG.unreadable);
    log.warn('sources', `spotify ${kind} gagal dibaca`, error);
    return fail('unavailable', MSG.sourceDown);
  }
  if (!entity) return fail('unreadable', MSG.unreadable);

  if (kind === 'track') return matchAndEmit(spotifyTracks(entity, 'track'), { single: true, source: 'spotify' }, deps, sink, signal);

  const name = entity.name ?? entity.title ?? 'Spotify';
  const url = `https://open.spotify.com/${kind}/${id}`;
  const tracks = spotifyTracks(entity, kind);
  if (kind === 'artist' && tracks.length === 0) return artistFromSuwwara(name, url, spotifyCover(entity), deps, sink, signal);
  if (tracks.length === 0) return fail('unreadable', 'Playlist ini kosong atau privat.');

  const { info, items } = collectionOf(tracks, {
    kind: kind === 'artist' ? 'artist' : kind,
    name,
    owner: kind === 'artist' ? null : entity.subtitle || null,
    cover: spotifyCover(entity),
    source: 'spotify',
    url,
  });
  sink.collection(info);
  return matchAndEmit(items, { single: false, source: 'spotify' }, deps, sink, signal);
}

const ARTIST_SONGS = 25;

/**
 * An artist embed without a track list: Suwwara already knows the artist's songs on YouTube Music by name, which
 * gives real video ids with no matching to do.
 */
async function artistFromSuwwara(
  name: string,
  url: string,
  cover: string,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  let songs: SuwwaraSong[];
  try {
    const page = await deps.suwwara.getJson<{ artistName?: string; songs?: SuwwaraSong[] }>(
      `/artist/${encodeURIComponent(name.slice(0, 100))}/songs`,
      { signal },
    );
    songs = (page.songs ?? []).slice(0, ARTIST_SONGS);
  } catch (error) {
    log.warn('sources', 'lagu artis dari Suwwara gagal', error);
    return fail('unavailable', MSG.unavailable);
  }
  const playable = songs.filter((song) => !(deps.maxTrackSec > 0 && song.durationSec > deps.maxTrackSec));
  if (playable.length === 0) return fail('not_found', 'Lagu artis ini tidak ditemukan di YouTube Music.');
  const { info, items } = collectionOf(playable, { kind: 'artist', name, owner: null, cover, source: 'spotify', url });
  sink.collection(info);
  for (const song of items) sink.track(songToTrack(song, 'spotify'));
  return { ok: true };
}
