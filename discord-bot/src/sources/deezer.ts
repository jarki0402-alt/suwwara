import { getJson } from '../http';
import { log } from '../log';
import type { ResolveOutcome, ResolveSink } from '../types';
import { collectionOf, fail, matchAndEmit, MSG } from './match';
import type { ExternalTrack, SourceDeps } from './match';

/** Deezer's public API needs no key and answers JSON for tracks, albums, public playlists and artists' top songs. */

interface DeezerTrack {
  title?: string;
  duration?: number;
  artist?: { name?: string };
  contributors?: Array<{ name?: string }>;
}

interface DeezerObject extends DeezerTrack {
  name?: string;
  error?: { message?: string; code?: number };
  nb_tracks?: number;
  cover_xl?: string;
  picture_xl?: string;
  creator?: { name?: string };
  tracks?: { data?: DeezerTrack[] };
  data?: DeezerTrack[];
}

export function deezerTrack(row: DeezerTrack): ExternalTrack {
  const names = [row.artist?.name, ...(row.contributors ?? []).map((person) => person.name)].filter((name): name is string => !!name);
  return { title: row.title ?? '', artists: [...new Set(names)], durationSec: row.duration ?? 0 };
}

export async function resolveDeezer(
  kind: 'track' | 'album' | 'playlist' | 'artist',
  id: string,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  let body: DeezerObject;
  let top: DeezerTrack[] = [];
  try {
    body = await getJson<DeezerObject>(`https://api.deezer.com/${kind}/${id}`, { signal });
    if (kind === 'artist' && !body.error) {
      top = (await getJson<DeezerObject>(`https://api.deezer.com/artist/${id}/top?limit=20`, { signal })).data ?? [];
    }
  } catch (error) {
    log.warn('sources', `deezer ${kind} gagal dibaca`, error);
    return fail('unavailable', MSG.sourceDown);
  }
  // Deezer answers 200 with an `error` object for a missing or private item.
  if (body.error) return fail(kind === 'track' ? 'not_found' : 'unreadable', kind === 'track' ? MSG.notFound : MSG.unreadable);

  if (kind === 'track') return matchAndEmit([deezerTrack(body)], { single: true, source: 'deezer' }, deps, sink, signal);

  const rows = (kind === 'artist' ? top : body.tracks?.data ?? []).map(deezerTrack).filter((track) => track.title);
  if (rows.length === 0) return fail('unreadable', MSG.unreadable);
  const { info, items } = collectionOf(rows, {
    kind,
    name: (kind === 'artist' ? body.name : body.title) ?? 'Deezer',
    owner: kind === 'album' ? body.artist?.name ?? null : kind === 'playlist' ? body.creator?.name ?? null : null,
    cover: (kind === 'album' ? body.cover_xl : body.picture_xl) ?? '',
    source: 'deezer',
    url: `https://www.deezer.com/${kind}/${id}`,
    totalTracks: kind === 'artist' ? rows.length : body.nb_tracks,
  });
  sink.collection(info);
  return matchAndEmit(items, { single: false, source: 'deezer' }, deps, sink, signal);
}
