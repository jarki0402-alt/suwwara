import { describe, expect, it } from 'vitest';
import { parseAllowedUrl } from '../src/security/urlGuard';
import { parseApplePlaylistPage } from '../src/sources/apple';
import { deezerTrack } from '../src/sources/deezer';
import { looksLikeLink } from '../src/sources/index';
import { collectionOf, matchAndEmit, splitArtists } from '../src/sources/match';
import { mixSeed, parseLink } from '../src/sources/parse';
import { soundCloudTrack } from '../src/sources/soundcloud';
import { parseSpotifyEmbed, spotifyCover, spotifyTracks } from '../src/sources/spotify';
import type { SuwwaraClient, SuwwaraSong } from '../src/suwwara/client';
import type { ResolveSink, TrackInfo } from '../src/types';
import { MAX_PLAYLIST_TRACKS } from '../src/types';

function parse(text: string) {
  const url = parseAllowedUrl(text);
  if (!url) throw new Error(`not allowed: ${text}`);
  return parseLink(url);
}

describe('parseLink: YouTube', () => {
  it('reads video links in every shape', () => {
    for (const link of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=10',
      'https://youtu.be/dQw4w9WgXcQ?si=abc',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
    ]) {
      expect(parse(link)).toEqual({ site: 'youtube', kind: 'video', source: 'youtube', videoId: 'dQw4w9WgXcQ', listId: null });
    }
    expect(parse('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toMatchObject({ source: 'ytmusic', videoId: 'dQw4w9WgXcQ' });
  });

  it('keeps the list id next to a video, and reads mixes and playlists', () => {
    expect(parse('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ')).toMatchObject({ kind: 'video', listId: 'RDdQw4w9WgXcQ' });
    expect(parse('https://music.youtube.com/playlist?list=PLabcdef123')).toEqual({ site: 'youtube', kind: 'playlist', source: 'ytmusic', listId: 'PLabcdef123' });
    expect(parse('https://music.youtube.com/playlist?list=OLAK5uy_abcdef')).toMatchObject({ kind: 'playlist', listId: 'OLAK5uy_abcdef' });
    expect(parse('https://music.youtube.com/playlist?list=RDAMVMdQw4w9WgXcQ')).toMatchObject({ kind: 'video', videoId: 'dQw4w9WgXcQ' });
    expect(mixSeed('RDdQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(mixSeed('RDCLAK5uy_x')).toBeNull();
  });

  it('reads album browse ids and refuses junk', () => {
    expect(parse('https://music.youtube.com/browse/MPREb_abcdEFGH123')).toEqual({ site: 'youtube', kind: 'album', albumId: 'MPREb_abcdEFGH123' });
    expect(parse('https://www.youtube.com/watch?v=short')).toEqual({ site: 'unsupported' });
    expect(parse('https://www.youtube.com/@someartist')).toEqual({ site: 'unsupported' });
  });
});

describe('parseLink: Spotify, Apple, Deezer, SoundCloud, others', () => {
  it('Spotify', () => {
    expect(parse('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=x')).toEqual({ site: 'spotify', kind: 'track', id: '4cOdK2wGLETKBW3PvgPWqT' });
    expect(parse('https://open.spotify.com/intl-id/album/4cOdK2wGLETKBW3PvgPWqT')).toMatchObject({ kind: 'album' });
    expect(parse('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M')).toMatchObject({ kind: 'playlist' });
    expect(parse('https://open.spotify.com/artist/4cOdK2wGLETKBW3PvgPWqT')).toMatchObject({ kind: 'artist' });
    expect(parse('https://open.spotify.com/track/../../x')).toEqual({ site: 'unsupported' });
    expect(parse('https://open.spotify.com/show/4cOdK2wGLETKBW3PvgPWqT')).toEqual({ site: 'unsupported' });
    expect(parse('https://spotify.link/abc')).toEqual({ site: 'short' });
  });

  it('Apple Music', () => {
    expect(parse('https://music.apple.com/id/song/some-song/1440857781')).toEqual({ site: 'apple', kind: 'song', id: '1440857781', country: 'id' });
    expect(parse('https://music.apple.com/us/album/some-album/1440857700?i=1440857781')).toEqual({ site: 'apple', kind: 'song', id: '1440857781', country: 'us' });
    expect(parse('https://music.apple.com/us/album/some-album/1440857700')).toEqual({ site: 'apple', kind: 'album', id: '1440857700', country: 'us' });
    expect(parse('https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb')).toMatchObject({
      kind: 'playlist',
      path: '/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb',
    });
    expect(parse('https://music.apple.com/us/album/x/notanid')).toEqual({ site: 'unsupported' });
  });

  it('Deezer', () => {
    expect(parse('https://www.deezer.com/en/track/3135556')).toEqual({ site: 'deezer', kind: 'track', id: '3135556' });
    expect(parse('https://www.deezer.com/playlist/908622995')).toMatchObject({ kind: 'playlist', id: '908622995' });
    expect(parse('https://deezer.com/fr/artist/27')).toMatchObject({ kind: 'artist' });
    expect(parse('https://link.deezer.com/s/abc')).toEqual({ site: 'short' });
    expect(parse('https://deezer.page.link/abc')).toEqual({ site: 'short' });
  });

  it('SoundCloud', () => {
    expect(parse('https://soundcloud.com/artist-name/track-name?in=x')).toEqual({ site: 'soundcloud', kind: 'track', url: 'https://soundcloud.com/artist-name/track-name' });
    expect(parse('https://soundcloud.com/artist-name/sets/my-set')).toEqual({ site: 'soundcloud', kind: 'set' });
    expect(parse('https://soundcloud.com/artist-name')).toEqual({ site: 'soundcloud', kind: 'profile' });
    expect(parse('https://on.soundcloud.com/abc')).toEqual({ site: 'short' });
  });

  it('other music sites go through Odesli', () => {
    expect(parse('https://tidal.com/browse/track/12345')).toMatchObject({ site: 'other', kind: 'odesli' });
    expect(parse('https://music.amazon.com/tracks/B0')).toMatchObject({ site: 'other', kind: 'odesli' });
    expect(parse('https://audiomack.com/a/song/b')).toMatchObject({ site: 'other' });
  });
});

describe('looksLikeLink', () => {
  it('tells links from song words', () => {
    expect(looksLikeLink('https://open.spotify.com/track/x')).toBe(true);
    expect(looksLikeLink('dengar ini https://youtu.be/dQw4w9WgXcQ keren')).toBe(true);
    expect(looksLikeLink('open.spotify.com/track/x')).toBe(true);
    expect(looksLikeLink('tulus hati-hati di jalan')).toBe(false);
    expect(looksLikeLink('lagu.mp3')).toBe(false);
  });
});

const SPOTIFY_PLAYLIST_HTML = `<!doctype html><html><body><div id="root"></div>
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      state: {
        data: {
          entity: {
            name: 'Top Hits Indonesia',
            subtitle: 'Spotify',
            coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover' }] },
            trackList: [
              { title: 'Hati-Hati di Jalan', subtitle: 'Tulus', duration: 242000, uri: 'spotify:track:a' },
              { title: 'Starving', subtitle: 'Hailee Steinfeld, Grey, Zedd', duration: 181000, uri: 'spotify:track:b' },
              { title: 'Some Podcast', subtitle: 'Host', duration: 3600000, uri: 'spotify:episode:c' },
            ],
          },
        },
      },
    },
  },
})}</script></body></html>`;

describe('Spotify embed parsing', () => {
  it('reads a playlist entity', () => {
    const entity = parseSpotifyEmbed(SPOTIFY_PLAYLIST_HTML);
    expect(entity?.name).toBe('Top Hits Indonesia');
    expect(spotifyCover(entity!)).toBe('https://i.scdn.co/image/cover');
    expect(spotifyTracks(entity!, 'playlist')).toEqual([
      { title: 'Hati-Hati di Jalan', artists: ['Tulus'], durationSec: 242 },
      { title: 'Starving', artists: ['Hailee Steinfeld', 'Grey', 'Zedd'], durationSec: 181 },
    ]);
  });

  it('reads a track entity', () => {
    const html = `<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{"entity":{"name":"Monokrom","artists":[{"name":"Tulus"}],"duration":213000}}}}}}</script>`;
    expect(spotifyTracks(parseSpotifyEmbed(html)!, 'track')).toEqual([{ title: 'Monokrom', artists: ['Tulus'], durationSec: 213 }]);
  });

  it('returns null on a page it does not know', () => {
    expect(parseSpotifyEmbed('<html>nothing</html>')).toBeNull();
    expect(parseSpotifyEmbed('<script id="__NEXT_DATA__" type="application/json">{not json</script>')).toBeNull();
  });
});

describe('other parsers', () => {
  it('Apple playlist page data', () => {
    const data = {
      data: [{ data: { sections: [
        { itemKind: 'containerDetailHeaderLockup', items: [{ title: 'Hits', trackCount: 2, subtitleLinks: [{ title: 'Apple Music' }], artwork: { dictionary: { url: 'https://is1.mzstatic.com/x/{w}x{h}{c}.{f}' } } }] },
        { itemKind: 'trackLockup', items: [{ title: 'Song A', artistName: 'Artist A', duration: 200000 }, { title: 'Song B', artistName: 'Artist B', duration: 180500 }] },
      ] } }],
    };
    const page = parseApplePlaylistPage(`<script type="application/json" id="serialized-server-data">${JSON.stringify(data)}</script>`);
    expect(page).toMatchObject({ name: 'Hits', owner: 'Apple Music', cover: 'https://is1.mzstatic.com/x/600x600cc.jpg', totalTracks: 2 });
    expect(page?.tracks).toEqual([
      { title: 'Song A', artists: ['Artist A'], durationSec: 200 },
      { title: 'Song B', artists: ['Artist B'], durationSec: 181 },
    ]);
  });

  it('Deezer and SoundCloud rows', () => {
    expect(deezerTrack({ title: 'X', duration: 200, artist: { name: 'A' }, contributors: [{ name: 'A' }, { name: 'B' }] })).toEqual({ title: 'X', artists: ['A', 'B'], durationSec: 200 });
    expect(soundCloudTrack('Monokrom by Tulus', 'Tulus')).toEqual({ title: 'Monokrom', artists: ['Tulus'], durationSec: 0 });
    expect(soundCloudTrack('Tulus - Monokrom', 'someuploader')).toEqual({ title: 'Monokrom', artists: ['Tulus', 'someuploader'], durationSec: 0 });
    expect(splitArtists('Tulus, Rossa & Afgan')).toEqual(['Tulus', 'Rossa', 'Afgan']);
  });

  it('caps a collection', () => {
    const items = Array.from({ length: MAX_PLAYLIST_TRACKS + 5 }, () => ({ durationSec: 10 }));
    const { info, items: kept } = collectionOf(items, { kind: 'playlist', name: 'x', owner: null, cover: '', source: 'spotify', url: 'https://x' });
    expect(kept).toHaveLength(MAX_PLAYLIST_TRACKS);
    expect(info.truncated).toBe(true);
    expect(info.totalTracks).toBe(MAX_PLAYLIST_TRACKS + 5);
  });
});

describe('matchAndEmit', () => {
  const song = (id: string, title: string, artist: string, durationSec: number): SuwwaraSong => ({ id, title, artist, durationSec, thumbnail: `https://i.ytimg.com/${id}` });
  const fakeClient = (results: SuwwaraSong[]) => ({ search: async () => results }) as unknown as SuwwaraClient;
  const collect = () => {
    const tracks: TrackInfo[] = [];
    const skipped: string[] = [];
    const sink: ResolveSink = { collection: () => {}, track: (t) => tracks.push(t), skipped: (s) => skipped.push(s.title), progress: () => {} };
    return { tracks, skipped, sink };
  };

  it('accepts a confident match and keeps the source title with the matched thumbnail', async () => {
    const { tracks, sink } = collect();
    const outcome = await matchAndEmit(
      [{ title: 'Monokrom', artists: ['Tulus'], durationSec: 213 }],
      { single: false, source: 'spotify' },
      { suwwara: fakeClient([song('aaaaaaaaaaa', 'Monokrom', 'Tulus', 214)]), maxTrackSec: 900 },
      sink,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: true });
    expect(tracks).toEqual([{ videoId: 'aaaaaaaaaaa', title: 'Monokrom', artist: 'Tulus', durationSec: 214, thumbnail: 'https://i.ytimg.com/aaaaaaaaaaa', source: 'spotify' }]);
  });

  it('skips a doubtful match inside a playlist', async () => {
    const { tracks, skipped, sink } = collect();
    await matchAndEmit(
      [{ title: 'Monokrom', artists: ['Tulus'], durationSec: 213 }],
      { single: false, source: 'spotify' },
      { suwwara: fakeClient([song('aaaaaaaaaaa', 'Monokrom', 'Tulus', 260)]), maxTrackSec: 900 },
      sink,
      new AbortController().signal,
    );
    expect(tracks).toHaveLength(0);
    expect(skipped).toEqual(['Monokrom']);
  });
});
