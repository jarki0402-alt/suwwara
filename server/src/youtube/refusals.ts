import type { Response } from 'express';

/**
 * Videos YouTube recently said no to, and why (2026-11). Without this a refused song cost the same anonymous attempts
 * on every tap of "Coba lagi", every quiet retry and every background retry: one night saw a single song asked 5 times
 * in 40 s, 15 requests to a YouTube that was already distrusting this VM's IP. Now the first refusal is the only one
 * that reaches YouTube until it expires, and the client is told what kind of no it was (see playability()).
 *
 * The reasons come from ytdlp-service (main.py, refusal_kind):
 *  - gone: private, removed, members-only, blocked in the VM's country. No retry will change it today.
 *  - account: age-restricted / sign-in only, and the backup account could not help (none set up, or it is resting).
 *    Shorter, so a newly added account gets its chance within the hour.
 *  - limited: "not a bot". Often brief, or about a few videos only: it holds back prefetches for a short while, but a
 *    listener's own tap always gets a fresh try (stream.ts resolveAudio; 2026-11-17, holding taps back too left phones
 *    silent over refusals that a retry or the backup account would have carried). The warmer's refusals are never
 *    stored here: it asks without the account, so its "no" says nothing about what a listener would get.
 *  - stuck: this backend's own verdict, never YouTube's words (noteStuck below). A song that keeps ending the same bad
 *    way: its fresh link refused 403 even after the backup account resolved it again, or its resolve dying mid-request
 *    (ytdlp-service killed by its watchdog, the backend's timeout). 2026-12-20: such songs looped all night, every retry
 *    a new ~300MB Node solve on the 1GB VM, CPU pinned for everyone. Ten minutes off, then it gets a fresh try.
 */
export type RefusalReason = 'gone' | 'account' | 'limited' | 'stuck';

export class ResolveRefusedError extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string,
  ) {
    super(message);
    this.name = 'ResolveRefusedError';
  }
}

const TTL_MS: Record<RefusalReason, number> = {
  gone: 24 * 60 * 60 * 1000,
  account: 60 * 60 * 1000,
  limited: 2 * 60 * 1000,
  stuck: 10 * 60 * 1000,
};
// Video ids come from any listener's taps, so the map is capped, not just left to expire.
const MAX_ENTRIES = 500;

const refusals = new Map<string, { reason: RefusalReason; until: number }>();

/** The reasons ytdlp-service can send. Not 'stuck': that one is only ever this backend's own (noteStuck). */
export function isRefusalReason(value: unknown): value is RefusalReason {
  return value === 'gone' || value === 'account' || value === 'limited';
}

export function rememberRefusal(videoId: string, reason: RefusalReason, now = Date.now()): void {
  refusals.delete(videoId);
  refusals.set(videoId, { reason, until: now + TTL_MS[reason] });
  while (refusals.size > MAX_ENTRIES) {
    const oldest = refusals.keys().next().value;
    if (oldest === undefined) break;
    refusals.delete(oldest);
  }
}

export function refusalFor(videoId: string, now = Date.now()): RefusalReason | null {
  const entry = refusals.get(videoId);
  if (!entry) return null;
  if (entry.until <= now) {
    refusals.delete(videoId);
    return null;
  }
  return entry.reason;
}

/** What the player needs to know: skip it for good, wait a little, or nothing known against it. */
export function playability(videoId: string): 'unplayable' | 'limited' | 'ok' {
  const reason = refusalFor(videoId);
  if (reason === 'gone' || reason === 'account' || reason === 'stuck') return 'unplayable';
  return reason ?? 'ok';
}

/**
 * The HTTP answer for a refused resolve, or null for any other error (which keeps its route's own 502). 410 says "this
 * song will not play, move on"; 503 + Retry-After says "YouTube is limiting the server, try again in a bit". A plain
 * <audio> element only sees "failed" either way, so the player asks /api/audio/:id/playability afterwards.
 */
export function refusalResponse(
  error: unknown,
): { status: 410 | 503; retryAfterSec?: number; body: { error: string; playability: 'unplayable' | 'limited' } } | null {
  if (!(error instanceof ResolveRefusedError)) return null;
  if (error.reason === 'limited') {
    return {
      status: 503,
      retryAfterSec: Math.round(TTL_MS.limited / 1000),
      body: { error: 'YouTube is limiting this server for now.', playability: 'limited' },
    };
  }
  return { status: 410, body: { error: 'YouTube does not allow this video to be played here.', playability: 'unplayable' } };
}

/** Answers a refused resolve with 410/503 (see refusalResponse); false for any other error. */
export function sendRefusal(res: Response, error: unknown): boolean {
  const refusal = refusalResponse(error);
  if (!refusal || res.headersSent) return false;
  if (refusal.retryAfterSec) res.setHeader('Retry-After', String(refusal.retryAfterSec));
  res.status(refusal.status).json(refusal.body);
  return true;
}

/** Reads ytdlp-service's error body (`{"detail": {"reason", "message"}}`); null for anything else. */
export function parseRefusal(body: string): { reason: RefusalReason; message: string } | null {
  try {
    const detail = (JSON.parse(body) as { detail?: { reason?: unknown; message?: unknown } }).detail;
    if (detail && isRefusalReason(detail.reason)) return { reason: detail.reason, message: String(detail.message ?? '') };
  } catch {
    // Not JSON: an older service, a proxy error page. Treated as an ordinary failure.
  }
  return null;
}

// One bad ending can be bad luck (a VM briefly out of breath, one link YouTube revoked), so it takes two within the
// window. Counted per video, capped like the refusals: the ids come from listeners' taps.
const STRIKES_TO_BRAKE = 2;
const STRIKE_WINDOW_MS = 15 * 60 * 1000;
// One play sends several chunk fetches at once (read-ahead, the phone's own Range requests), and when its link dies
// each of them gives up on its own. The first version counted every one of those, so a single failed play put the song
// on hold at once (2026-12-20: three "giving up"s in the same second, then 10 minutes of "not allowed", on songs a
// second try would have played). Bad endings closer together than this are the same attempt and count once.
const STRIKE_MIN_GAP_MS = 60 * 1000;
const MAX_STRIKE_ENTRIES = 200;
const strikes = new Map<string, { count: number; first: number; last: number }>();

/**
 * One more time a song ended badly in a way retrying will not fix soon (see 'stuck' above). True when this was the
 * strike that put it on hold: the player's playability check then answers "unplayable" and it moves on (the toast it
 * already shows for refused songs), instead of asking again and again.
 */
export function noteStuck(videoId: string, why: string, now = Date.now()): boolean {
  const entry = strikes.get(videoId);
  const fresh = !entry || now - entry.first > STRIKE_WINDOW_MS;
  if (!fresh && now - entry.last < STRIKE_MIN_GAP_MS) return false;
  const next = fresh ? { count: 1, first: now, last: now } : { count: entry.count + 1, first: entry.first, last: now };
  strikes.delete(videoId);
  if (next.count >= STRIKES_TO_BRAKE) {
    rememberRefusal(videoId, 'stuck', now);
    // eslint-disable-next-line no-console
    console.warn(`[audio] ${videoId}: ${why} again, on hold for ${TTL_MS.stuck / 60_000} minutes so it stops looping`);
    return true;
  }
  strikes.set(videoId, next);
  while (strikes.size > MAX_STRIKE_ENTRIES) {
    const oldest = strikes.keys().next().value;
    if (oldest === undefined) break;
    strikes.delete(oldest);
  }
  return false;
}

/** For tests. */
export function clearRefusals(): void {
  refusals.clear();
  strikes.clear();
}

setInterval(
  () => {
    const now = Date.now();
    for (const [videoId, entry] of refusals) if (entry.until <= now) refusals.delete(videoId);
    for (const [videoId, entry] of strikes) if (now - entry.first > STRIKE_WINDOW_MS) strikes.delete(videoId);
  },
  5 * 60 * 1000,
).unref();
