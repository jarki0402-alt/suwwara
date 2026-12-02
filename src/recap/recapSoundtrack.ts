import { buildAudioUrl, prefetchAudioResolveOnly } from '../api/musicClient';
import { audioEngine } from '../audio-engine/AudioEngine';
import { followedDevice } from '../connect/connectStore';
import { useJamStore } from '../stores/jamStore';
import { usePlayerStore } from '../stores/playerStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { Recap } from './recapApi';

/**
 * Rekap Suwwara's soundtrack: the listener's own top songs behind the cards, from their middle (where a song is
 * already going, not its intro), changing on a few cards.
 *
 * - Its own <audio> element, apart from the player: the queue, the lock screen song and the listening counts (which
 *   follow audioEngine only, so the recap never counts itself) stay as they were. The player is paused while the
 *   story plays and resumed when it closes, if it was playing.
 * - The element is created and started inside the tap on the banner (startRecapSoundtrack): iPhone Safari lets a page
 *   start sound only from a tap, and an element started that way may then change songs on its own, which a swipe
 *   (not a tap) would need.
 * - Not in a Jam (pausing would pause the room) or while this device steers another (its sound is elsewhere).
 * - Fades where the browser lets a page set the volume; iPhone Safari does not (volume is read-only there), so there
 *   it is a clean cut between songs.
 */

// Into the song: past most intros, before most first choruses end.
const START_AT_SEC = 45;
const FADE_OUT_MS = 350;
const FADE_IN_MS = 700;
const VOLUME = 0.85;

let element: HTMLAudioElement | null = null;
let currentId: string | null = null;
let muted = false;
let resumePlayer = false;
let fadeTimer: ReturnType<typeof setInterval> | undefined;
let swapToken = 0;

const quality = (): 'high' | 'low' => (useSettingsStore.getState().dataSaver ? 'low' : 'high');

/** Which song plays behind each card (by the card's key in RecapStory). A few changes, not one per card. */
export function soundtrackPlan(recap: Recap): Record<string, string | null> {
  const songs = recap.topSongs;
  const first = songs[0]?.id ?? null;
  const second = songs[1]?.id ?? first;
  const opener = songs[2]?.id ?? second;
  const artistName = recap.topArtists[0]?.name;
  const artistSong = songs.find((song) => song.artist === artistName)?.id ?? first;
  return {
    intro: opener,
    minutes: opener,
    artist: artistSong,
    artists: artistSong,
    song: first,
    songs: first,
    clock: second,
    days: second,
    podcast: second,
    summary: first,
  };
}

function fadeTo(target: number, ms: number): Promise<void> {
  const audio = element;
  if (fadeTimer) clearInterval(fadeTimer);
  if (!audio) return Promise.resolve();
  return new Promise((resolve) => {
    const from = audio.volume;
    const start = performance.now();
    fadeTimer = setInterval(() => {
      const progress = Math.min(1, (performance.now() - start) / ms);
      try {
        audio.volume = from + (target - from) * progress;
      } catch {
        // Read-only volume (iPhone): nothing to fade.
      }
      if (progress >= 1) {
        clearInterval(fadeTimer);
        fadeTimer = undefined;
        resolve();
      }
    }, 40);
  });
}

function allowed(): boolean {
  return useJamStore.getState().role === 'solo' && followedDevice() === null;
}

function load(songId: string): void {
  if (!element) return;
  currentId = songId;
  element.src = `${buildAudioUrl(songId, quality())}#t=${START_AT_SEC}`;
  if (!muted) void element.play().catch(() => {});
}

/** Called inside the tap that opens the story, with the first card's song. */
export function startRecapSoundtrack(recap: Recap): void {
  if (!allowed()) return;
  const plan = soundtrackPlan(recap);
  // The other songs of the story are resolved ahead, one at a time in the server's background lane.
  for (const id of new Set(Object.values(plan))) if (id && id !== plan.intro) prefetchAudioResolveOnly(id, quality());
  if (!element) {
    element = new Audio();
    element.preload = 'auto';
    // The song loops while a card is read for long; on the next card it changes anyway.
    element.loop = true;
  }
  resumePlayer = usePlayerStore.getState().isPlaying;
  if (resumePlayer) audioEngine.pause();
  try {
    element.volume = 0;
  } catch {
    // read-only
  }
  if (plan.intro) {
    load(plan.intro);
    void fadeTo(VOLUME, FADE_IN_MS);
  }
}

/** The song for the card now on screen (null: keep what plays). */
export async function playRecapTrack(songId: string | null): Promise<void> {
  if (!element || !songId || songId === currentId) return;
  const token = ++swapToken;
  if (!element.paused) await fadeTo(0, FADE_OUT_MS);
  if (token !== swapToken || !element) return;
  load(songId);
  void fadeTo(VOLUME, FADE_IN_MS);
}

export function isRecapSoundtrackOn(): boolean {
  return element !== null;
}

export function setRecapMuted(value: boolean): void {
  muted = value;
  if (!element) return;
  if (value) element.pause();
  else void element.play().catch(() => {});
}

export function isRecapMuted(): boolean {
  return muted;
}

/** The story closed: the soundtrack fades out and the player picks up where it was, if it was playing. */
export function stopRecapSoundtrack(): void {
  const audio = element;
  element = null;
  currentId = null;
  swapToken += 1;
  if (audio) {
    const finish = () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    };
    if (audio.paused) finish();
    else {
      const from = audio.volume;
      const start = performance.now();
      const timer = setInterval(() => {
        const progress = Math.min(1, (performance.now() - start) / FADE_OUT_MS);
        try {
          audio.volume = from * (1 - progress);
        } catch {
          // read-only
        }
        if (progress >= 1) {
          clearInterval(timer);
          finish();
        }
      }, 40);
    }
  }
  if (resumePlayer) {
    resumePlayer = false;
    void audioEngine.play().catch(() => {});
  }
}
