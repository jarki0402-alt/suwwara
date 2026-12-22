import { describe, expect, it } from 'vitest';
import { lyricsWindow, pagePlain, parseLrc } from '../src/player/lyrics';
import { clampBitrateKbps, ffmpegArgs } from '../src/player/audioPipe';
import { PlayHistory, PLAYED_COOLDOWN_MS, filterCandidates, pickSeed, songKey } from '../src/player/autoplay';
import type { Track } from '../src/types';
import type { SuwwaraSong } from '../src/suwwara/client';

function track(id: string, over: Partial<Track> = {}): Track {
  return { videoId: id, title: `Lagu ${id}`, artist: 'Artis', durationSec: 200, thumbnail: '', source: 'youtube', requestedBy: 'u1', batchId: null, ...over };
}
function song(id: string, over: Partial<SuwwaraSong> = {}): SuwwaraSong {
  return { id, title: `Judul ${id}`, artist: `Penyanyi ${id}`, durationSec: 200, thumbnail: 'https://x/y.jpg', ...over };
}

describe('parseLrc', () => {
  it('expands lines with several timestamps and sorts them', () => {
    const lines = parseLrc('[ar:Someone]\n[offset:+500]\n[00:12.50]Hello\n[00:05.00][01:02.25]Chorus\n[00:20.00]\n[1:03]Short tag');
    expect(lines).toEqual([
      { timeSec: 5, text: 'Chorus' },
      { timeSec: 12.5, text: 'Hello' },
      { timeSec: 20, text: '' },
      { timeSec: 62.25, text: 'Chorus' },
      { timeSec: 63, text: 'Short tag' },
    ]);
  });

  it('strips enhanced-LRC word tags and ignores junk lines', () => {
    expect(parseLrc('not lyrics\n[00:01.00]<00:01.00>Hi <00:01.50>there')).toEqual([{ timeSec: 1, text: 'Hi there' }]);
    expect(parseLrc('')).toEqual([]);
  });
});

describe('lyricsWindow', () => {
  const lines = parseLrc('[00:01]a\n[00:02]b\n[00:03]c\n[00:04]d\n[00:05]e\n[00:06]f');

  it('before the first line: nothing current, the first two lines next', () => {
    expect(lyricsWindow(lines, 0.5)).toEqual({ before: [], current: null, after: ['a', 'b'], index: -1 });
  });
  it('middle: two before, two after', () => {
    expect(lyricsWindow(lines, 4.2)).toEqual({ before: ['b', 'c'], current: 'd', after: ['e', 'f'], index: 3 });
  });
  it('first and last lines', () => {
    expect(lyricsWindow(lines, 1)).toEqual({ before: [], current: 'a', after: ['b', 'c'], index: 0 });
    expect(lyricsWindow(lines, 999)).toEqual({ before: ['d', 'e'], current: 'f', after: [], index: 5 });
  });
  it('empty lyrics', () => {
    expect(lyricsWindow([], 10)).toEqual({ before: [], current: null, after: [], index: -1 });
  });
});

describe('pagePlain', () => {
  it('keeps short text as one page', () => {
    expect(pagePlain('a\nb\n\nc')).toEqual(['a\nb\n\nc']);
    expect(pagePlain('   \n')).toEqual([]);
  });
  it('breaks between lines and never exceeds the limit', () => {
    const text = Array.from({ length: 50 }, (_, i) => `baris ke ${i}`).join('\n');
    const pages = pagePlain(text, 100);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(100);
    expect(pages.join('\n')).toBe(text);
  });
  it('hard-splits a line longer than a page', () => {
    const pages = pagePlain('x'.repeat(250), 100);
    expect(pages.map((p) => p.length)).toEqual([100, 100, 50]);
  });
});

describe('bitrate', () => {
  it('clamps the channel bitrate to 64..128 kbps', () => {
    expect(clampBitrateKbps(64_000)).toBe(64);
    expect(clampBitrateKbps(96_000)).toBe(96);
    expect(clampBitrateKbps(8_000)).toBe(64);
    expect(clampBitrateKbps(384_000)).toBe(128);
    expect(clampBitrateKbps(undefined)).toBe(64);
    expect(clampBitrateKbps(Number.NaN)).toBe(64);
  });
  it('ffmpeg only reads the pipe and encodes in music mode', () => {
    const args = ffmpegArgs(96);
    expect(args.join(' ')).toBe(
      '-hide_banner -loglevel error -protocol_whitelist pipe -i pipe:0 -vn -ac 2 -ar 48000 -c:a libopus -application audio -compression_level 5 -b:a 96k -vbr on -frame_duration 20 -f ogg pipe:1',
    );
  });
});

describe('/bebas seeds', () => {
  it('rotates over the last 3 human requests, newest first, never autoplay picks', () => {
    const history = [track('h1'), track('h2'), track('auto', { requestedBy: null }), track('h3'), track('h4')];
    expect(pickSeed(history, 0)?.videoId).toBe('h4');
    expect(pickSeed(history, 1)?.videoId).toBe('h3');
    expect(pickSeed(history, 2)?.videoId).toBe('h2');
    expect(pickSeed(history, 3)?.videoId).toBe('h4');
  });
  it('no human request, no seed', () => {
    expect(pickSeed([track('a', { requestedBy: null })], 0)).toBeNull();
    expect(pickSeed([], 5)).toBeNull();
  });
});

describe('/bebas filter', () => {
  const now = 1_000_000_000;

  it('drops recently played, queued, other versions, and bad durations', () => {
    const history = new PlayHistory();
    history.markPlayed({ videoId: 'played', title: 'Lama', artist: 'X' }, now - 1000);
    history.markPlayed({ videoId: 'v1', title: 'Hujan', artist: 'Band A' }, now - 1000);
    const queued = [track('queued', { title: 'Antre', artist: 'Y' })];
    const current = track('cur', { title: 'Sekarang', artist: 'Z' });
    const picked = filterCandidates(
      [
        song('played'),
        song('queued'),
        song('cur'),
        song('v2', { title: 'Hujan (Live Version)', artist: 'Band A, Teman' }),
        song('zero', { durationSec: 0 }),
        song('long', { durationSec: 4000 }),
        song('ok1'),
        song('ok1dup', { title: 'Judul ok1 [Official Video]', artist: 'Penyanyi ok1' }),
        song('ok2'),
      ],
      { history, queued, current, maxTrackSec: 900, now },
    );
    expect(picked.map((t) => t.videoId)).toEqual(['ok1', 'ok2']);
    expect(picked[0]).toMatchObject({ source: 'ytmusic', requestedBy: null, batchId: null });
  });

  it('the 3-hour cooldown expires', () => {
    const history = new PlayHistory();
    history.markPlayed({ videoId: 'a', title: 'A', artist: 'B' }, now - PLAYED_COOLDOWN_MS - 1);
    expect(filterCandidates([song('a')], { history, queued: [], current: null, maxTrackSec: 900, now })).toHaveLength(1);
  });

  it('history is hard-capped', () => {
    const history = new PlayHistory(5);
    for (let i = 0; i < 20; i += 1) history.markPlayed({ videoId: `id${i}`, title: `t${i}`, artist: 'a' }, now);
    expect(history.size).toBe(5);
    expect(history.playedRecently('id0', now)).toBe(false);
    expect(history.playedRecently('id19', now)).toBe(true);
  });

  it('songKey treats versions of one song as the same', () => {
    expect(songKey('Hujan (Official Video)', 'Band A & B')).toBe(songKey('Hujan - Remastered 2011', 'Band A'));
    expect(songKey('Hujan feat. C', 'Band A')).toBe(songKey('HUJAN', 'band a'));
    expect(songKey('Hujan', 'Band A')).not.toBe(songKey('Panas', 'Band A'));
  });
});
