import { useEffect, useMemo, useRef } from 'react';
import type { Song } from '../api/types';
import type { PlaybackState } from '../audio-engine/types';
import { audioEngine } from '../audio-engine/AudioEngine';
import { frameTicker } from '../audio-engine/frameTicker';
import {
  clearMediaSessionHandlers,
  registerMediaSessionHandlers,
  setMediaSessionMetadata,
  setMediaSessionPlaybackState,
  setMediaSessionPositionState,
  type MediaSessionHandlers,
} from './mediaSessionManager';

/**
 * How long a load may run before the lock screen stops saying "playing". A track change passes through 'loading' and
 * the widget keeps ⏸ then (it flipping to ▶ on every skip was the "gak sinkron" complaint). A load still going after
 * this is a stall (bad signal, a phone asleep in the background): saying "playing" over silence left the Android
 * notification showing ⏸ for music that had stopped, with nothing to tap that would try again.
 */
const STUCK_LOADING_MS = 15_000;

interface UseMediaSessionOptions extends MediaSessionHandlers {
  song: Song | null;
  status: PlaybackState['status'];
  onSeek: (timeSec: number) => void;
}

/** Wires the lock-screen / notification-bar media controls to playback actions. */
export function useMediaSession(options: UseMediaSessionOptions): void {
  const { song, status } = options;
  const isPlaying = status === 'playing' || status === 'loading';

  // The OS keeps whichever functions it was given; these forward to the newest ones, so the handlers never have to be
  // swapped (and never pass through "none registered") when the queue or a Jam changes what next/previous mean.
  const latest = useRef<MediaSessionHandlers>(options);
  useEffect(() => {
    latest.current = options;
  });
  const handlers = useMemo<MediaSessionHandlers>(
    () => ({
      onPlay: () => latest.current.onPlay(),
      onPause: () => latest.current.onPause(),
      onNext: () => latest.current.onNext(),
      onPrevious: () => latest.current.onPrevious(),
      onSeek: (timeSec) => latest.current.onSeek?.(timeSec),
    }),
    [],
  );

  useEffect(() => {
    registerMediaSessionHandlers(handlers);
    return clearMediaSessionHandlers;
  }, [handlers]);

  // Again each time a song actually starts sounding: by then the <audio> elements exist, which is what WebKit needs
  // before it shows ⏮⏭ at all (see registerMediaSessionHandlers).
  useEffect(() => {
    if (status === 'playing') registerMediaSessionHandlers(handlers);
  }, [status, song?.id, handlers]);

  useEffect(() => {
    if (song) setMediaSessionMetadata(song);
  }, [song]);

  useEffect(() => {
    setMediaSessionPlaybackState(song ? (isPlaying ? 'playing' : 'paused') : 'none');
    if (!song || status !== 'loading') return;
    const timeoutId = setTimeout(() => setMediaSessionPlaybackState('paused'), STUCK_LOADING_MS);
    return () => clearTimeout(timeoutId);
  }, [song, status, isPlaying]);

  useEffect(() => {
    if (!song || !isPlaying) return;
    // The OS lock-screen scrubber interpolates position on its own between
    // updates (using duration/position/playbackRate) — it doesn't need a fresh
    // value every animation frame, and that native-bridge call is one of the
    // pricier things this app does per frame on a phone.
    let lastUpdateMs = 0;
    return frameTicker.subscribe((timestampMs) => {
      if (timestampMs - lastUpdateMs < 1000) return;
      lastUpdateMs = timestampMs;
      setMediaSessionPositionState(audioEngine.getDuration(), audioEngine.getCurrentTime());
    });
  }, [song, isPlaying]);
}
