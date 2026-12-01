import { SHORT_LINK_HOSTS } from '../security/urlGuard';

/**
 * Which page a (already allowlisted) link points at, as IDs pulled out with strict regexes. Pure, so every site's URL
 * shapes are testable without the network, and so nothing downstream ever puts a raw piece of the user's URL into a
 * request it builds.
 */

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const LIST_ID = /^[A-Za-z0-9_-]{2,80}$/;
const ALBUM_BROWSE_ID = /^MPREb_[A-Za-z0-9_-]{5,40}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const NUMERIC_ID = /^\d{1,15}$/;
const APPLE_PLAYLIST_ID = /^pl\.[A-Za-z0-9.-]{1,80}$/;

export type ParsedLink =
  | { site: 'youtube'; kind: 'video'; source: 'youtube' | 'ytmusic'; videoId: string; listId: string | null }
  | { site: 'youtube'; kind: 'playlist'; source: 'youtube' | 'ytmusic'; listId: string }
  | { site: 'youtube'; kind: 'album'; albumId: string }
  | { site: 'spotify'; kind: 'track' | 'album' | 'playlist' | 'artist'; id: string }
  | { site: 'apple'; kind: 'song'; id: string; country: string }
  | { site: 'apple'; kind: 'album' | 'artist'; id: string; country: string }
  | { site: 'apple'; kind: 'playlist'; id: string; country: string; path: string }
  | { site: 'deezer'; kind: 'track' | 'album' | 'playlist' | 'artist'; id: string }
  | { site: 'soundcloud'; kind: 'track'; url: string }
  | { site: 'soundcloud'; kind: 'set' | 'profile' }
  | { site: 'other'; kind: 'odesli'; url: string }
  | { site: 'short' }
  | { site: 'unsupported' };

const ODESLI_DOMAINS = ['tidal.com', 'pandora.com', 'anghami.com', 'boomplay.com', 'audiomack.com', 'audius.co'];

function onDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function segments(url: URL): string[] {
  return url.pathname.split('/').filter(Boolean);
}

export function parseLink(url: URL): ParsedLink {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (SHORT_LINK_HOSTS.has(host)) return { site: 'short' };
  if (host === 'youtu.be' || onDomain(host, 'youtube.com')) return parseYouTube(url, host);
  if (onDomain(host, 'spotify.com')) return parseSpotify(url);
  if (host === 'music.apple.com' || host === 'itunes.apple.com') return parseApple(url);
  if (onDomain(host, 'deezer.com')) return parseDeezer(url);
  if (onDomain(host, 'soundcloud.com')) return parseSoundCloud(url);
  if (host.startsWith('music.amazon.') || ODESLI_DOMAINS.some((domain) => onDomain(host, domain))) {
    return { site: 'other', kind: 'odesli', url: url.href };
  }
  return { site: 'unsupported' };
}

/** The video a YouTube "Mix" list is built around: `RD<id>` or `RDAMVM<id>`. */
export function mixSeed(listId: string): string | null {
  for (const prefix of ['RDAMVM', 'RDMM', 'RD']) {
    const rest = listId.startsWith(prefix) ? listId.slice(prefix.length) : '';
    if (VIDEO_ID.test(rest)) return rest;
  }
  return null;
}

function parseYouTube(url: URL, host: string): ParsedLink {
  const source = host === 'music.youtube.com' ? 'ytmusic' : 'youtube';
  const parts = segments(url);
  const rawList = url.searchParams.get('list');
  const listId = rawList && LIST_ID.test(rawList) ? rawList : null;
  let videoId: string | null = null;
  if (host === 'youtu.be') videoId = parts[0] ?? null;
  else if (parts[0] === 'watch') videoId = url.searchParams.get('v');
  else if (['shorts', 'live', 'embed', 'v'].includes(parts[0] ?? '')) videoId = parts[1] ?? null;
  else if (parts[0] === 'browse' && parts[1] && ALBUM_BROWSE_ID.test(parts[1])) return { site: 'youtube', kind: 'album', albumId: parts[1] };

  if (videoId && VIDEO_ID.test(videoId)) return { site: 'youtube', kind: 'video', source, videoId, listId };
  if (listId) {
    // A mix link without v= still names its seed video inside the list id.
    const seed = listId.startsWith('RD') ? mixSeed(listId) : null;
    if (seed) return { site: 'youtube', kind: 'video', source, videoId: seed, listId };
    return { site: 'youtube', kind: 'playlist', source, listId };
  }
  return { site: 'unsupported' };
}

function parseSpotify(url: URL): ParsedLink {
  let parts = segments(url);
  // open.spotify.com/intl-id/track/... and /embed/track/... are the same page.
  if (/^intl-[a-z]{2}(-[a-z]{2,4})?$/i.test(parts[0] ?? '')) parts = parts.slice(1);
  if (parts[0] === 'embed') parts = parts.slice(1);
  const [type, id] = parts;
  if ((type === 'track' || type === 'album' || type === 'playlist' || type === 'artist') && id && SPOTIFY_ID.test(id)) {
    return { site: 'spotify', kind: type, id };
  }
  return { site: 'unsupported' };
}

function parseApple(url: URL): ParsedLink {
  const parts = segments(url);
  const country = /^[a-z]{2}$/i.test(parts[0] ?? '') ? (parts[0] as string).toLowerCase() : 'us';
  const rest = /^[a-z]{2}$/i.test(parts[0] ?? '') ? parts.slice(1) : parts;
  const type = rest[0];
  // The id is the last path segment; the slug before it is optional (`/us/album/1440857781` works too).
  const id = rest[rest.length - 1] ?? '';
  if (type === 'song' && NUMERIC_ID.test(id)) return { site: 'apple', kind: 'song', id, country };
  if (type === 'album' && NUMERIC_ID.test(id)) {
    const trackId = url.searchParams.get('i');
    if (trackId && NUMERIC_ID.test(trackId)) return { site: 'apple', kind: 'song', id: trackId, country };
    return { site: 'apple', kind: 'album', id, country };
  }
  if (type === 'artist' && NUMERIC_ID.test(id)) return { site: 'apple', kind: 'artist', id, country };
  if (type === 'playlist' && APPLE_PLAYLIST_ID.test(id)) {
    const slug = rest.length >= 3 && /^[\p{L}\p{N}%._-]{1,200}$/u.test(rest[1] ?? '') ? rest[1] : 'playlist';
    return { site: 'apple', kind: 'playlist', id, country, path: `/${country}/playlist/${slug}/${id}` };
  }
  return { site: 'unsupported' };
}

function parseDeezer(url: URL): ParsedLink {
  let parts = segments(url);
  if (/^[a-z]{2}(-[a-z]{2})?$/i.test(parts[0] ?? '')) parts = parts.slice(1);
  const [type, id] = parts;
  if ((type === 'track' || type === 'album' || type === 'playlist' || type === 'artist') && id && NUMERIC_ID.test(id)) {
    return { site: 'deezer', kind: type, id };
  }
  return { site: 'unsupported' };
}

const SOUNDCLOUD_SLUG = /^[A-Za-z0-9_%.-]{1,200}$/;
const SOUNDCLOUD_PROFILE_TABS = new Set(['likes', 'tracks', 'albums', 'reposts', 'followers', 'following', 'popular-tracks', 'comments']);

function parseSoundCloud(url: URL): ParsedLink {
  const parts = segments(url);
  if (parts.length >= 2 && parts[1] === 'sets') return { site: 'soundcloud', kind: 'set' };
  const [user, slug] = parts;
  if (user && slug && !SOUNDCLOUD_PROFILE_TABS.has(slug) && SOUNDCLOUD_SLUG.test(user) && SOUNDCLOUD_SLUG.test(slug)) {
    // Rebuilt from the path alone: oEmbed gets a clean canonical URL, never the user's query string.
    return { site: 'soundcloud', kind: 'track', url: `https://soundcloud.com/${user}/${slug}` };
  }
  if (parts.length >= 1) return { site: 'soundcloud', kind: 'profile' };
  return { site: 'unsupported' };
}
