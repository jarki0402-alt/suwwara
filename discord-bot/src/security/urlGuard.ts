import { BROWSER_UA, fetchWithTimeout, readTextCapped } from '../http';

/**
 * Anything a Discord user pastes passes through here before the bot looks at it. The bot runs next to the Suwwara
 * backend, Postgres and the GCP metadata server (169.254.169.254), so a bot that fetched whatever URL it was given
 * would be an SSRF hole into all of them. The rule is therefore an allowlist, never a blocklist: a link is only read
 * when its host belongs to a music site the bot knows, and even then the bot fetches URLs it builds itself from IDs
 * pulled out with strict regexes. The single exception is short-link expansion, guarded hop by hop below.
 */

/** Registrable domains whose host or any subdomain is accepted (`open.spotify.com`, `link.deezer.com`). */
const ALLOWED_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'spotify.com',
  'spotify.link',
  'apple.com',
  'deezer.com',
  'soundcloud.com',
  'tidal.com',
  'pandora.com',
  'anghami.com',
  'boomplay.com',
  'audiomack.com',
  'audius.co',
];

// page.link is Firebase's shared short-link domain: any app can own a subdomain, so only Deezer's exact host counts.
const ALLOWED_EXACT_HOSTS = ['deezer.page.link'];

// Amazon Music lives on per-country domains. Listing them beats a wildcard TLD, which would let `music.amazon.evil`
// through if such a TLD ever existed.
const AMAZON_MUSIC_HOST = /^music\.amazon\.(com|ca|com\.mx|com\.br|co\.uk|de|fr|it|es|nl|se|pl|in|co\.jp|com\.au|ae|sa|sg|com\.tr)$/;

/** Hosts whose only job is to redirect to a real page: the one place a user-supplied URL is fetched. */
export const SHORT_LINK_HOSTS = new Set(['spotify.link', 'link.deezer.com', 'deezer.page.link', 'on.soundcloud.com']);

const MAX_HOPS = 5;
const HOP_TIMEOUT_MS = 8_000;

export function isAllowedHost(hostname: string): boolean {
  // A trailing dot is the same DNS name; strip it so `spotify.com.` is judged like `spotify.com`.
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.includes('..')) return false;
  if (ALLOWED_EXACT_HOSTS.includes(host)) return true;
  if (AMAZON_MUSIC_HOST.test(host)) return true;
  // Suffix match on a dot boundary: `x.spotify.com` passes, `spotify.com.evil.io` and `evilspotify.com` do not.
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * The user's text as a URL the bot may look at, or null. Accepts a bare `open.spotify.com/...` (people copy without
 * the scheme) but never `http:`: there is no music site here that needs it, and plain http is where internal services
 * answer.
 */
export function parseAllowedUrl(text: string): URL | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  // URL drops a default :443 by itself, so any port left here is a non-standard one.
  if (url.port && url.port !== '443') return null;
  if (!isAllowedHost(url.hostname)) return null;
  return url;
}

/**
 * Follows a short link's redirects by hand (redirect:'manual') so every hop is checked against the allowlist before
 * the bot requests it: a short link that points at `http://backend:8787` is refused at that hop, never fetched.
 * Returns the first URL that is not a short link any more.
 */
export async function expandShortLink(url: URL, signal: AbortSignal): Promise<URL> {
  let current = url;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (!SHORT_LINK_HOSTS.has(current.hostname.toLowerCase())) return current;
    const response = await fetchWithTimeout(current.href, {
      redirect: 'manual',
      signal,
      timeoutMs: HOP_TIMEOUT_MS,
      headers: { 'user-agent': BROWSER_UA },
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      const next = resolveLocation(location, current);
      if (!next) throw new Error('Short link mengarah ke situs yang tidak didukung.');
      current = next;
      continue;
    }
    // spotify.link answers browsers with a 200 page that redirects in JavaScript. The target is still only taken if
    // it passes the same allowlist, and the page itself is read with a small cap.
    if (response.ok) {
      const body = await readTextCapped(response, 256 * 1024).catch(() => '');
      const found = body.match(/https:\/\/(?:open\.spotify\.com|(?:www\.)?deezer\.com|soundcloud\.com)\/[^\s"'<>\\]+/);
      const next = found ? parseAllowedUrl(found[0]) : null;
      if (next && !SHORT_LINK_HOSTS.has(next.hostname.toLowerCase())) return next;
    } else {
      await response.body?.cancel().catch(() => {});
    }
    throw new Error(`Short link tidak bisa dibuka (${response.status}).`);
  }
  throw new Error('Short link terlalu banyak berpindah alamat.');
}

function resolveLocation(location: string, base: URL): URL | null {
  try {
    return parseAllowedUrl(new URL(location, base).href);
  } catch {
    return null;
  }
}
