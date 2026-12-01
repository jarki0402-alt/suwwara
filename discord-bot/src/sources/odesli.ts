import { getJson } from '../http';
import { log } from '../log';
import { parseAllowedUrl } from '../security/urlGuard';
import type { ResolveOutcome, ResolveSink } from '../types';
import { fail, matchAndEmit, MSG } from './match';
import type { SourceDeps } from './match';
import { parseLink } from './parse';
import { resolveYouTubeVideo } from './youtube';

/**
 * Tidal, Amazon Music, Pandora, Anghami, Boomplay, Audiomack, Audius: Odesli (song.link) knows the same song on
 * YouTube for most of them, which beats a text search. The user's URL is only sent to Odesli as a parameter; the bot
 * itself never requests it.
 */

interface OdesliEntity {
  type?: string;
  title?: string;
  artistName?: string;
}

interface OdesliResponse {
  entityUniqueId?: string;
  entitiesByUniqueId?: Record<string, OdesliEntity>;
  linksByPlatform?: Record<string, { url?: string } | undefined>;
}

const SINGLE_ONLY = 'Dari situs ini baru link lagu yang didukung. Kirim link lagunya, bukan album atau playlist.';

export async function resolveOdesli(url: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  let body: OdesliResponse;
  try {
    body = await getJson<OdesliResponse>(`https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(url)}&userCountry=ID`, { signal });
  } catch (error) {
    log.warn('sources', 'odesli gagal', error);
    return fail('unavailable', MSG.sourceDown);
  }
  const entity = body.entityUniqueId ? body.entitiesByUniqueId?.[body.entityUniqueId] : undefined;
  if (entity?.type && entity.type !== 'song') return fail('unreadable', SINGLE_ONLY);

  for (const platform of ['youtubeMusic', 'youtube']) {
    const link = body.linksByPlatform?.[platform]?.url;
    const parsed = link ? parseAllowedUrl(link) : null;
    const target = parsed ? parseLink(parsed) : null;
    if (target?.site === 'youtube' && target.kind === 'video') {
      return resolveYouTubeVideo(target.videoId, null, 'other', deps, sink, signal);
    }
  }
  if (!entity?.title) return fail('not_found', MSG.notFound);
  return matchAndEmit(
    [{ title: entity.title, artists: entity.artistName ? [entity.artistName] : [], durationSec: 0 }],
    { single: true, source: 'other' },
    deps,
    sink,
    signal,
  );
}
