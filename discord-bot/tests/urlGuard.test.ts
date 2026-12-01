import { describe, expect, it } from 'vitest';
import { expandShortLink, isAllowedHost, parseAllowedUrl } from '../src/security/urlGuard';

describe('parseAllowedUrl', () => {
  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    'https://spotify.link/abc123',
    'https://music.apple.com/us/album/x/123?i=456',
    'https://www.deezer.com/en/track/3135556',
    'https://link.deezer.com/s/abc',
    'https://deezer.page.link/abc',
    'https://soundcloud.com/user/song',
    'https://on.soundcloud.com/abc',
    'https://listen.tidal.com/track/1',
    'https://music.amazon.co.jp/albums/B0',
    'https://audius.co/x/y',
    'https://open.spotify.com:443/track/4cOdK2wGLETKBW3PvgPWqT',
    'open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    'https://OPEN.SPOTIFY.COM/track/4cOdK2wGLETKBW3PvgPWqT',
  ])('allows %s', (text) => {
    expect(parseAllowedUrl(text)).not.toBeNull();
  });

  it.each([
    'http://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    'https://open.spotify.com:8443/track/x',
    'https://open.spotify.com:80/track/x',
    'https://user:pass@open.spotify.com/track/x',
    'https://user@open.spotify.com/track/x',
    'https://spotify.com.evil.io/track/x',
    'https://evilspotify.com/track/x',
    'https://youtube.com.attacker.net/watch?v=dQw4w9WgXcQ',
    'https://x.page.link/abc',
    'https://music.amazon.evil/x',
    'https://backend:8787/api/audio/x',
    'http://backend:8787/api/audio/x',
    'https://postgres:5432/',
    'https://169.254.169.254/computeMetadata/v1/',
    'http://169.254.169.254/computeMetadata/v1/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://localhost/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://open.spotify.com/x',
    'data:text/html,hi',
    'https://open.spotify.com/track/x https://backend:8787',
    '',
    'just some words',
  ])('denies %s', (text) => {
    expect(parseAllowedUrl(text)).toBeNull();
  });
});

describe('isAllowedHost', () => {
  it('matches only on a dot boundary', () => {
    expect(isAllowedHost('spotify.com')).toBe(true);
    expect(isAllowedHost('x.spotify.com')).toBe(true);
    expect(isAllowedHost('spotify.com.')).toBe(true);
    expect(isAllowedHost('notspotify.com')).toBe(false);
    expect(isAllowedHost('spotify.co')).toBe(false);
  });
});

describe('expandShortLink', () => {
  it('returns a non-short link untouched without fetching', async () => {
    const url = new URL('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
    await expect(expandShortLink(url, new AbortController().signal)).resolves.toBe(url);
  });

  it('refuses a redirect to an internal host', async () => {
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requested.push(String(input));
      return new Response(null, { status: 302, headers: { location: 'http://backend:8787/api/admin' } });
    }) as typeof fetch;
    try {
      await expect(expandShortLink(new URL('https://spotify.link/abc'), new AbortController().signal)).rejects.toThrow();
      expect(requested).toEqual(['https://spotify.link/abc']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('follows allowed hops and stops at the real page', async () => {
    const realFetch = globalThis.fetch;
    const hops: Record<string, string> = {
      'https://link.deezer.com/s/abc': 'https://deezer.page.link/xyz',
      'https://deezer.page.link/xyz': 'https://www.deezer.com/track/3135556',
    };
    globalThis.fetch = (async (input: string | URL | Request) =>
      new Response(null, { status: 301, headers: { location: hops[String(input)] ?? '' } })) as typeof fetch;
    try {
      const result = await expandShortLink(new URL('https://link.deezer.com/s/abc'), new AbortController().signal);
      expect(result.href).toBe('https://www.deezer.com/track/3135556');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('gives up on a redirect loop', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://spotify.link/again' } })) as typeof fetch;
    try {
      await expect(expandShortLink(new URL('https://spotify.link/abc'), new AbortController().signal)).rejects.toThrow();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
