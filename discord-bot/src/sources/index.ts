import { log } from '../log';
import { expandShortLink, parseAllowedUrl } from '../security/urlGuard';
import type { ResolveOutcome, ResolveSink } from '../types';
import { resolveApple } from './apple';
import { resolveDeezer } from './deezer';
import { fail, MSG, songToTrack, tooLongMessage } from './match';
import type { SourceDeps } from './match';
import { resolveOdesli } from './odesli';
import { parseLink } from './parse';
import type { ParsedLink } from './parse';
import { resolveSoundCloud } from './soundcloud';
import { resolveSpotify } from './spotify';
import { resolveYouTubeAlbum, resolveYouTubePlaylist, resolveYouTubeVideo } from './youtube';

export type { SourceDeps } from './match';
export { parseLink } from './parse';

const UNSUPPORTED = 'Link ini belum didukung. Kirim link YouTube, Spotify, Apple Music, Deezer, SoundCloud, atau ketik judul lagu.';
const SOUNDCLOUD_SET = 'Playlist SoundCloud belum didukung. Kirim link lagunya.';
const SOUNDCLOUD_PROFILE = 'Ini halaman profil SoundCloud. Kirim link lagunya.';

const SCHEME_URL = /\bhttps?:\/\/\S+/i;
// A bare `open.spotify.com/track/...` with no scheme, as some apps copy it. Needs a path so "lagu.mp3" stays words.
const BARE_URL = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*$/i;

/** True when the text is (or contains) a link rather than song words. The drop channel uses it to ignore chatter. */
export function looksLikeLink(text: string): boolean {
  const trimmed = text.trim();
  return SCHEME_URL.test(trimmed) || BARE_URL.test(trimmed);
}

function linkIn(text: string): string | null {
  const trimmed = text.trim();
  const found = trimmed.match(SCHEME_URL)?.[0];
  if (found) return found.replace(/[)>\].,!?]+$/, '');
  return BARE_URL.test(trimmed) ? trimmed : null;
}

/**
 * The bot's one entry point for "play this": typed words, or a link from any of the supported music sites. Whatever
 * the input, what reaches the sink is YouTube video ids, found one at a time.
 */
export async function resolveInput(input: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  const link = linkIn(input);
  if (!link) return resolveSearch(input.trim(), deps, sink, signal);

  let url = parseAllowedUrl(link);
  if (!url) return fail('unsupported_link', UNSUPPORTED);
  let parsed = parseLink(url);
  if (parsed.site === 'short') {
    try {
      url = await expandShortLink(url, signal);
    } catch (error) {
      log.warn('sources', 'short link gagal dibuka', error);
      return fail('unreadable', 'Short link ini tidak bisa dibuka. Coba kirim link lengkapnya.');
    }
    parsed = parseLink(url);
  }
  try {
    return await resolveParsed(parsed, deps, sink, signal);
  } catch (error) {
    log.error('sources', `resolve ${parsed.site} gagal`, error);
    return fail('unavailable', MSG.unavailable);
  }
}

function resolveParsed(parsed: ParsedLink, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  switch (parsed.site) {
    case 'youtube':
      if (parsed.kind === 'video') return resolveYouTubeVideo(parsed.videoId, parsed.listId, parsed.source, deps, sink, signal);
      if (parsed.kind === 'playlist') return resolveYouTubePlaylist(parsed.listId, parsed.source, deps, sink, signal);
      return resolveYouTubeAlbum(parsed.albumId, deps, sink, signal);
    case 'spotify':
      return resolveSpotify(parsed.kind, parsed.id, deps, sink, signal);
    case 'apple':
      return resolveApple(parsed, deps, sink, signal);
    case 'deezer':
      return resolveDeezer(parsed.kind, parsed.id, deps, sink, signal);
    case 'soundcloud':
      if (parsed.kind === 'track') return resolveSoundCloud(parsed.url, deps, sink, signal);
      return Promise.resolve(fail('unreadable', parsed.kind === 'set' ? SOUNDCLOUD_SET : SOUNDCLOUD_PROFILE));
    case 'other':
      return resolveOdesli(parsed.url, deps, sink, signal);
    case 'short':
    case 'unsupported':
      return Promise.resolve(fail('unsupported_link', UNSUPPORTED));
  }
}

async function resolveSearch(text: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  if (!text) return fail('not_found', MSG.notFound);
  let songs;
  try {
    songs = await deps.suwwara.search(text, 5, signal);
  } catch (error) {
    if (signal.aborted) return { ok: true };
    log.warn('sources', 'pencarian gagal', error);
    return fail('unavailable', MSG.unavailable);
  }
  const first = songs[0];
  if (!first) return fail('not_found', MSG.notFound);
  // Search already drops very long uploads, but the bot's own limit can be lower than the backend's.
  if (deps.maxTrackSec > 0 && first.durationSec > deps.maxTrackSec) {
    const shorter = songs.find((song) => song.durationSec <= deps.maxTrackSec);
    if (!shorter) return fail('unreadable', tooLongMessage(deps.maxTrackSec));
    sink.track(songToTrack(shorter, 'search'));
    return { ok: true };
  }
  sink.track(songToTrack(first, 'search'));
  return { ok: true };
}
