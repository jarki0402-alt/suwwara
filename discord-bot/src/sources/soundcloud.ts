import { getJson, HttpError } from '../http';
import { log } from '../log';
import type { ResolveOutcome, ResolveSink } from '../types';
import { fail, matchAndEmit, MSG } from './match';
import type { ExternalTrack, SourceDeps } from './match';

/**
 * SoundCloud's own audio is not played (the bot plays YouTube only); oEmbed gives the title and uploader without an
 * API key, and the song is looked up on YouTube Music by those words.
 */

/** "Song by Artist" / "Artist - Song" as SoundCloud titles usually read, with the uploader as a fallback artist. */
export function soundCloudTrack(title: string, author: string): ExternalTrack {
  let name = title.trim();
  const artists: string[] = [];
  const by = ` by ${author}`;
  if (author && name.toLowerCase().endsWith(by.toLowerCase())) name = name.slice(0, -by.length).trim();
  const dash = name.match(/^(.+?)\s[-–]\s(.+)$/);
  if (dash?.[1] && dash[2]) {
    artists.push(dash[1].trim());
    name = dash[2].trim();
  }
  if (author && !artists.includes(author)) artists.push(author);
  return { title: name, artists, durationSec: 0 };
}

export async function resolveSoundCloud(trackUrl: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  let body: { title?: string; author_name?: string };
  try {
    body = await getJson(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(trackUrl)}`, { signal });
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403)) return fail('not_found', MSG.notFound);
    log.warn('sources', 'soundcloud oembed gagal', error);
    return fail('unavailable', MSG.sourceDown);
  }
  if (!body.title) return fail('not_found', MSG.notFound);
  return matchAndEmit([soundCloudTrack(body.title, body.author_name ?? '')], { single: true, source: 'soundcloud' }, deps, sink, signal);
}
