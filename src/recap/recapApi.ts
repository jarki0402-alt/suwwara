import { apiGet } from '../api/musicClient';
import { sendListeningNow } from '../stats/listeningStats';

/** Mirrors server/src/metrics/recap.ts `Recap`. */
export interface RecapSong {
  id: string;
  title: string;
  artist: string;
  image: string | null;
  plays: number;
  minutes: number;
}

export interface RecapArtist {
  id: string | null;
  name: string;
  image: string | null;
  plays: number;
  minutes: number;
}

export interface Recap {
  month: string;
  inProgress: boolean;
  ready: boolean;
  minutes: number;
  podcastMinutes: number;
  plays: number;
  completed: number;
  songCount: number;
  artistCount: number;
  topSongs: RecapSong[];
  topArtists: RecapArtist[];
  hours: number[];
  activeDays: number;
  daysInMonth: number;
  longestStreak: number;
  topDay: { day: string; minutes: number } | null;
}

export interface RecapResponse {
  /** Null outside the admin's schedule (admin console → Rekap): no banner, no story. */
  recap: Recap | null;
  months: string[];
}

// The Home banner asks once, then reuses the answer for a while: Home is opened many times a session and the month
// barely moves between two visits. Opening the story itself always asks again (after sending the latest counts).
const BANNER_TTL_MS = 10 * 60_000;
let latest: { at: number; value: Promise<RecapResponse | null> } | null = null;

export function latestRecapForBanner(): Promise<RecapResponse | null> {
  if (latest && Date.now() - latest.at < BANNER_TTL_MS) return latest.value;
  const value = apiGet<RecapResponse>('/api/recap').catch(() => null);
  latest = { at: Date.now(), value };
  return value;
}

/** The month for the story: the listening counted on this device so far is sent first, so the last songs are in it. */
export async function loadRecap(month: string): Promise<RecapResponse> {
  await sendListeningNow().catch(() => {});
  const response = await apiGet<RecapResponse>(month === 'latest' ? '/api/recap' : `/api/recap/${encodeURIComponent(month)}`);
  if (month === 'latest') latest = { at: Date.now(), value: Promise.resolve(response) };
  return response;
}
