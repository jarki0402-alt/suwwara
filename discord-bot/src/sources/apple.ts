import { BROWSER_UA, getJson, getText } from '../http';
import { log } from '../log';
import type { ResolveOutcome, ResolveSink } from '../types';
import { collectionOf, fail, matchAndEmit, MSG } from './match';
import type { ExternalTrack, SourceDeps } from './match';

/**
 * Apple Music through the public iTunes Lookup API (no key, stable for a decade). Playlists are not in that API, so
 * they are read from the web page's embedded server data: best effort, it breaks whenever Apple reshapes the page.
 */

interface ITunesResult {
  wrapperType?: string;
  kind?: string;
  trackName?: string;
  artistName?: string;
  collectionName?: string;
  trackTimeMillis?: number;
  artworkUrl100?: string;
  trackCount?: number;
}

const PLAYLIST_UNREADABLE = 'Playlist Apple Music belum bisa dibaca. Coba link lagu atau album.';

function bigArtwork(url: string | undefined): string {
  if (!url?.startsWith('https://')) return '';
  return url.replace(/\/\d+x\d+bb\./, '/600x600bb.');
}

function toTrack(result: ITunesResult): ExternalTrack {
  return {
    title: result.trackName ?? '',
    artists: result.artistName ? [result.artistName] : [],
    durationSec: Math.round((result.trackTimeMillis ?? 0) / 1000),
  };
}

export async function resolveApple(
  link: { kind: 'song' | 'album' | 'artist' | 'playlist'; id: string; country: string; path?: string },
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  if (link.kind === 'playlist') return resolveApplePlaylist(link.path ?? '', link.id, deps, sink, signal);

  const limit = link.kind === 'artist' ? '&limit=25' : link.kind === 'album' ? '&limit=200' : '';
  let results: ITunesResult[];
  try {
    const body = await getJson<{ results?: ITunesResult[] }>(
      `https://itunes.apple.com/lookup?id=${link.id}&entity=song&country=${link.country}${limit}`,
      { signal },
    );
    results = body.results ?? [];
  } catch (error) {
    log.warn('sources', `apple ${link.kind} gagal dibaca`, error);
    return fail('unavailable', MSG.sourceDown);
  }
  const songs = results.filter((result) => result.wrapperType === 'track' && result.kind === 'song' && result.trackName);
  if (link.kind === 'song') {
    if (songs.length === 0) return fail('not_found', MSG.notFound);
    return matchAndEmit([toTrack(songs[0] as ITunesResult)], { single: true, source: 'apple' }, deps, sink, signal);
  }

  const head = results.find((result) => result.wrapperType === (link.kind === 'album' ? 'collection' : 'artist'));
  if (!head || songs.length === 0) return fail('unreadable', MSG.unreadable);
  const { info, items } = collectionOf(songs.map(toTrack), {
    kind: link.kind,
    name: (link.kind === 'album' ? head.collectionName : head.artistName) ?? 'Apple Music',
    owner: link.kind === 'album' ? head.artistName ?? null : null,
    cover: bigArtwork(head.artworkUrl100 ?? songs[0]?.artworkUrl100),
    source: 'apple',
    url: `https://music.apple.com/${link.country}/${link.kind}/${link.id}`,
    totalTracks: head.trackCount,
  });
  sink.collection(info);
  return matchAndEmit(items, { single: false, source: 'apple' }, deps, sink, signal);
}

interface ApplePlaylistPage {
  name: string;
  owner: string | null;
  cover: string;
  totalTracks: number;
  tracks: ExternalTrack[];
}

interface AppleSection {
  itemKind?: string;
  items?: Array<{
    title?: string;
    artistName?: string;
    duration?: number;
    trackCount?: number;
    subtitleLinks?: Array<{ title?: string }>;
    artwork?: { dictionary?: { url?: string } };
  }>;
}

/** Reads the `serialized-server-data` JSON of a music.apple.com playlist page (shape seen 2026-12). */
export function parseApplePlaylistPage(html: string): ApplePlaylistPage | null {
  const match = html.match(/<script[^>]*\bid="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!match?.[1]) return null;
  let sections: AppleSection[];
  try {
    const data = JSON.parse(match[1]) as { data?: Array<{ data?: { sections?: AppleSection[] } }> };
    sections = data.data?.[0]?.data?.sections ?? [];
  } catch {
    return null;
  }
  const header = sections.find((section) => section.itemKind === 'containerDetailHeaderLockup')?.items?.[0];
  const rows = sections.filter((section) => section.itemKind === 'trackLockup').flatMap((section) => section.items ?? []);
  const tracks = rows
    .filter((row) => row.title)
    .map((row) => ({
      title: row.title as string,
      artists: row.artistName ? [row.artistName] : [],
      durationSec: Math.round((row.duration ?? 0) / 1000),
    }));
  if (tracks.length === 0) return null;
  const artwork = header?.artwork?.dictionary?.url ?? '';
  return {
    name: header?.title ?? 'Apple Music',
    owner: header?.subtitleLinks?.[0]?.title ?? null,
    cover: artwork.startsWith('https://') ? artwork.replace('{w}', '600').replace('{h}', '600').replace('{c}', 'cc').replace('{f}', 'jpg') : '',
    totalTracks: header?.trackCount ?? tracks.length,
    tracks,
  };
}

async function resolveApplePlaylist(
  path: string,
  id: string,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  if (!path) return fail('unreadable', PLAYLIST_UNREADABLE);
  let page: ApplePlaylistPage | null;
  try {
    page = parseApplePlaylistPage(await getText(`https://music.apple.com${path}`, { signal, headers: { 'user-agent': BROWSER_UA } }));
  } catch (error) {
    log.warn('sources', `apple playlist ${id} gagal dibaca`, error);
    return fail('unreadable', PLAYLIST_UNREADABLE);
  }
  if (!page) return fail('unreadable', PLAYLIST_UNREADABLE);
  const { info, items } = collectionOf(page.tracks, {
    kind: 'playlist',
    name: page.name,
    owner: page.owner,
    cover: page.cover,
    source: 'apple',
    url: `https://music.apple.com${path}`,
    totalTracks: page.totalTracks,
  });
  sink.collection(info);
  return matchAndEmit(items, { single: false, source: 'apple' }, deps, sink, signal);
}
