import YTMusic from 'ytmusic-api';
import { log } from '../log';
import type { SuwwaraSong } from '../suwwara/client';
import type { ResolveOutcome, ResolveSink, SourceName, TrackInfo } from '../types';
import { collectionOf, fail, MSG, songToTrack, tooLongMessage } from './match';
import type { SourceDeps } from './match';

/** As the backend returns it (server/src/youtube/details.ts SongDetails). */
interface SongDetails {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  durationSec: number;
  thumbnail: string;
}

/** As the backend returns it (server/src/youtube/artistPage.ts AlbumPage). */
interface AlbumPage {
  id: string;
  name: string;
  thumbnail: string;
  artist: string;
  songs: SuwwaraSong[];
}

const MIX_TRACKS = 50;
// ytmusic-api (axios underneath) has no timeout of its own and follows every continuation of a playlist.
const YTMUSIC_TIMEOUT_MS = 20_000;

let ytmusic: Promise<YTMusic> | null = null;

function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ytmusic-api tidak menjawab dalam ${ms} ms`)), ms);
    const onAbort = (): void => reject(new Error('dibatalkan'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/** One client for the bot's lifetime: initialize() fetches YouTube Music's config page, no need to repeat it. */
function getYTMusic(signal: AbortSignal): Promise<YTMusic> {
  ytmusic ??= (async () => {
    const client = new YTMusic();
    await client.initialize({ GL: 'ID', HL: 'id' });
    return client;
  })().catch((error: unknown) => {
    ytmusic = null;
    throw error;
  });
  return withTimeout(ytmusic, YTMUSIC_TIMEOUT_MS, signal);
}

async function details(videoId: string, deps: SourceDeps, signal: AbortSignal, source: SourceName): Promise<TrackInfo> {
  try {
    const song = await deps.suwwara.getJson<SongDetails>(`/details/${videoId}`, { signal });
    return { videoId, title: song.title, artist: song.artist, durationSec: song.durationSec || 0, thumbnail: song.thumbnail || '', source };
  } catch (error) {
    // The song can still play: the audio route does not need details. The card just says less.
    log.warn('sources', `details ${videoId} gagal`, error);
    return { videoId, title: 'Lagu dari YouTube', artist: '', durationSec: 0, thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, source };
  }
}

function tooLong(durationSec: number, deps: SourceDeps): boolean {
  return deps.maxTrackSec > 0 && durationSec > deps.maxTrackSec;
}

export async function resolveYouTubeVideo(
  videoId: string,
  listId: string | null,
  source: SourceName,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  if (listId && !listId.startsWith('RD') && !listId.startsWith('LL') && listId !== 'WL') {
    // A song opened from inside a playlist: the link means the playlist. Liked/Watch Later are private by nature.
    const outcome = await resolveYouTubePlaylist(listId, source, deps, sink, signal);
    if (outcome.ok) return outcome;
  }
  const seed = await details(videoId, deps, signal, source);
  if (listId?.startsWith('RD')) return resolveMix(seed, listId, deps, sink, signal);
  if (tooLong(seed.durationSec, deps)) return fail('unreadable', tooLongMessage(deps.maxTrackSec));
  sink.track(seed);
  return { ok: true };
}

async function resolveMix(seed: TrackInfo, listId: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  let similar: SuwwaraSong[] = [];
  try {
    similar = await deps.suwwara.similar(seed.videoId, MIX_TRACKS);
  } catch (error) {
    log.warn('sources', `mix ${seed.videoId} gagal`, error);
  }
  const rest = similar.filter((song) => song.id !== seed.videoId);
  const all = [seed, ...rest.map((song) => songToTrack(song, seed.source))].slice(0, MIX_TRACKS);
  const { info, items } = collectionOf(all, {
    kind: 'mix',
    name: `Mix: ${seed.title}`,
    owner: seed.artist || null,
    cover: seed.thumbnail,
    source: seed.source,
    url: `https://music.youtube.com/watch?v=${seed.videoId}&list=${listId}`,
  });
  if (signal.aborted) return { ok: true };
  sink.collection(info);
  for (const track of items) {
    if (tooLong(track.durationSec, deps)) sink.skipped({ title: track.title, artist: track.artist });
    else sink.track(track);
  }
  return { ok: true };
}

export async function resolveYouTubePlaylist(
  listId: string,
  source: SourceName,
  deps: SourceDeps,
  sink: ResolveSink,
  signal: AbortSignal,
): Promise<ResolveOutcome> {
  let playlist: Awaited<ReturnType<YTMusic['getPlaylist']>>;
  let videos: Awaited<ReturnType<YTMusic['getPlaylistVideos']>>;
  try {
    const client = await getYTMusic(signal);
    playlist = await withTimeout(client.getPlaylist(listId), YTMUSIC_TIMEOUT_MS, signal);
    videos = await withTimeout(client.getPlaylistVideos(listId), YTMUSIC_TIMEOUT_MS, signal);
  } catch (error) {
    if (signal.aborted) return { ok: true };
    log.warn('sources', `playlist ${listId} gagal dibaca`, error);
    return fail('unreadable', 'Playlist YouTube ini tidak bisa dibaca. Mungkin privat, atau coba lagi sebentar.');
  }
  const tracks: TrackInfo[] = videos
    .filter((video) => /^[A-Za-z0-9_-]{11}$/.test(video.videoId))
    .map((video) => ({
      videoId: video.videoId,
      title: video.name,
      artist: video.artist?.name ?? '',
      durationSec: video.duration ?? 0,
      thumbnail: video.thumbnails.at(-1)?.url ?? '',
      source,
    }));
  if (tracks.length === 0) return fail('unreadable', 'Playlist ini kosong atau privat.');
  const { info, items } = collectionOf(tracks, {
    kind: 'playlist',
    name: playlist.name || 'Playlist YouTube',
    owner: playlist.artist?.name || null,
    cover: playlist.thumbnails.at(-1)?.url ?? tracks[0]?.thumbnail ?? '',
    source,
    url: `https://${source === 'ytmusic' ? 'music' : 'www'}.youtube.com/playlist?list=${listId}`,
    totalTracks: playlist.videoCount,
  });
  sink.collection(info);
  for (const track of items) {
    if (tooLong(track.durationSec, deps)) sink.skipped({ title: track.title, artist: track.artist });
    else sink.track(track);
  }
  return { ok: true };
}

export async function resolveYouTubeAlbum(albumId: string, deps: SourceDeps, sink: ResolveSink, signal: AbortSignal): Promise<ResolveOutcome> {
  let album: AlbumPage;
  try {
    album = await deps.suwwara.getJson<AlbumPage>(`/albums/${albumId}`, { signal });
  } catch (error) {
    log.warn('sources', `album ${albumId} gagal`, error);
    return fail('unavailable', MSG.unavailable);
  }
  const tracks = (album.songs ?? []).map((song) => songToTrack(song, 'ytmusic'));
  if (tracks.length === 0) return fail('unreadable', MSG.unreadable);
  const { info, items } = collectionOf(tracks, {
    kind: 'album',
    name: album.name,
    owner: album.artist || null,
    cover: album.thumbnail || '',
    source: 'ytmusic',
    url: `https://music.youtube.com/browse/${albumId}`,
  });
  sink.collection(info);
  for (const track of items) {
    if (tooLong(track.durationSec, deps)) sink.skipped({ title: track.title, artist: track.artist });
    else sink.track(track);
  }
  return { ok: true };
}
