import { fetchWithTimeout, HttpError, readTextCapped } from '../http';
import { log } from '../log';

/**
 * The bot talks to Suwwara exactly like a phone would: it signs in as a normal (non-admin) account and calls the same
 * /api routes the PWA calls. Nothing in the backend knows or cares that this "device" is a Discord bot, which is the
 * point: the backend's code stays untouched, and its limits (PriorityLimiter, disk cache, refusal memory) apply to the
 * bot as to everyone else.
 */

/** As the backend returns it (server/src/youtube/search.ts SearchSong). */
export interface SuwwaraSong {
  id: string;
  title: string;
  artist: string;
  artistId?: string | null;
  durationSec: number;
  thumbnail: string;
  album?: string | null;
  albumId?: string | null;
}

/** As the backend returns it (server/src/youtube/lyrics.ts LyricsPayload). */
export type LyricsPayload =
  | { type: 'synced'; source: string; lrc: string; matchedDurationSec: number }
  | { type: 'plain'; source: string; text: string; matchedDurationSec: number | null }
  | { type: 'instrumental' }
  | { type: 'none' };

export interface AudioStream {
  body: ReadableStream<Uint8Array>;
  /** Whole file size when the backend says (Content-Range / Content-Length), else null. */
  totalBytes: number | null;
}

/** The backend refused this song for good (private, removed, members-only): skip it, never retry. */
export class SongRefusedError extends Error {}

const SESSION_COOKIE = 'suwwara_session';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const JSON_TIMEOUT_MS = 15_000;
// A resolve can wait behind other people's in the backend's single-lane queue (CLAUDE.md rule #3), then take up to
// 25s itself. Only the wait for the first byte is bounded here; once audio flows, the player watches for stalls.
const AUDIO_HEADERS_TIMEOUT_MS = 45_000;

export class SuwwaraClient {
  private cookie: string | null = null;
  private signingIn: Promise<void> | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly username: string,
    private readonly password: string,
  ) {}

  async signIn(): Promise<void> {
    this.signingIn ??= (async () => {
      try {
        const response = await fetchWithTimeout(`${this.baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'SuwwaraDiscordBot/0.1' },
          body: JSON.stringify({ username: this.username, password: this.password }),
          timeoutMs: JSON_TIMEOUT_MS,
        });
        const text = await readTextCapped(response, 64 * 1024);
        if (!response.ok) throw new HttpError(response.status, `Login akun bot ke Suwwara gagal (${response.status}): ${text.slice(0, 200)}`);
        const body = JSON.parse(text) as { user?: { mustChangePassword?: boolean } };
        if (body.user?.mustChangePassword) {
          throw new Error('Akun bot masih memakai sandi sementara. Masuk sekali ke Suwwara sebagai akun bot, ganti sandinya, lalu isi SUWWARA_BOT_PASSWORD dengan sandi baru.');
        }
        const setCookie = response.headers.getSetCookie().find((line) => line.startsWith(`${SESSION_COOKIE}=`));
        if (!setCookie) throw new Error('Login berhasil tetapi Suwwara tidak mengirim cookie sesi.');
        this.cookie = setCookie.split(';')[0] ?? null;
        log.info('suwwara', `masuk sebagai ${this.username}`);
      } finally {
        this.signingIn = null;
      }
    })();
    return this.signingIn;
  }

  /** One request with the session cookie; signs in again once on 401 (session expired or revoked). */
  private async request(
    path: string,
    init: { timeoutMs: number; signal?: AbortSignal; headers?: Record<string, string>; timeoutScope?: 'whole' | 'headers' },
  ): Promise<Response> {
    if (!this.cookie) await this.signIn();
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchWithTimeout(`${this.baseUrl}${path}`, {
        timeoutMs: init.timeoutMs,
        timeoutScope: init.timeoutScope,
        signal: init.signal,
        headers: { ...init.headers, cookie: this.cookie ?? '', 'user-agent': 'SuwwaraDiscordBot/0.1' },
      });
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel().catch(() => {});
        this.cookie = null;
        await this.signIn();
        continue;
      }
      return response;
    }
  }

  /** GET a JSON route under /api (path starts with '/'). For routes this file has no helper for yet. */
  async getJson<T>(path: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const response = await this.request(`/api${path}`, { timeoutMs: options.timeoutMs ?? JSON_TIMEOUT_MS, signal: options.signal });
    const text = await readTextCapped(response, 4 * 1024 * 1024);
    if (!response.ok) throw new HttpError(response.status, `Suwwara ${path.split('?')[0]} menjawab ${response.status}`);
    return JSON.parse(text) as T;
  }

  async search(query: string, limit = 10, signal?: AbortSignal): Promise<SuwwaraSong[]> {
    const { songs } = await this.getJson<{ songs: SuwwaraSong[] }>(`/search?q=${encodeURIComponent(query.slice(0, 120))}&limit=${limit}`, { signal });
    return songs;
  }

  async similar(videoId: string, limit = 20): Promise<SuwwaraSong[]> {
    if (!VIDEO_ID.test(videoId)) return [];
    const { songs } = await this.getJson<{ songs: SuwwaraSong[] }>(`/similar/${videoId}?limit=${limit}`);
    return songs;
  }

  async lyrics(videoId: string): Promise<LyricsPayload> {
    if (!VIDEO_ID.test(videoId)) return { type: 'none' };
    return this.getJson<LyricsPayload>(`/lyrics/${videoId}`, { timeoutMs: 20_000 });
  }

  /** Pre-resolves a song in the backend's LOW lane, so the next track starts at once without jumping anyone's queue. */
  async warm(videoId: string, signal?: AbortSignal): Promise<void> {
    if (!VIDEO_ID.test(videoId)) return;
    const response = await this.request(`/api/audio/${videoId}/resolve?priority=low`, { timeoutMs: 60_000, signal });
    await response.body?.cancel().catch(() => {});
  }

  /**
   * The song's bytes (m4a/AAC, high quality) from `startByte` on, at playback (HIGH) priority. The body is a stream:
   * the caller pipes it on and never holds the whole file (CLAUDE.md rule #2).
   */
  async openAudio(videoId: string, startByte: number, signal: AbortSignal): Promise<AudioStream> {
    if (!VIDEO_ID.test(videoId)) throw new SongRefusedError('ID video tidak valid.');
    const headers: Record<string, string> = startByte > 0 ? { range: `bytes=${startByte}-` } : {};
    const response = await this.request(`/api/audio/${videoId}`, { timeoutMs: AUDIO_HEADERS_TIMEOUT_MS, signal, headers, timeoutScope: 'headers' });
    if (response.status === 410 || response.status === 451) {
      await response.body?.cancel().catch(() => {});
      throw new SongRefusedError('YouTube tidak mengizinkan lagu ini diputar.');
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(response.status, `Audio ${videoId} gagal dimuat (${response.status}).`);
    }
    const range = response.headers.get('content-range')?.split('/')[1];
    const length = Number(response.headers.get('content-length'));
    const totalBytes = range && range !== '*' ? Number(range) : Number.isFinite(length) && startByte === 0 ? length : null;
    return { body: response.body, totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null };
  }
}
