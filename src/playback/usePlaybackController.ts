import { useCallback, useEffect, useRef } from 'react';
import type { Song } from '../api/types';
import { cacheSongs } from '../api/songCache';
import { fetchPlayability, prefetchAudioResolveOnly } from '../api/musicClient';
import { audioEngine, isAndroid } from '../audio-engine/AudioEngine';
import { AudioCache } from '../audio-engine/AudioCache';
import { useAudioEngine } from '../audio-engine/useAudioEngine';
import { useToast } from '../components/Toast/ToastProvider';
import { useConnectStore } from '../connect/connectStore';
import { remotePlayhead, remoteSeek, remoteSetPlaying, remoteTogglePlay } from '../connect/remote';
import { isEpisode } from '../podcast/episodeRegistry';
import { continueWithEpisode, playEpisode, songToEpisode, upNextFor } from '../podcast/playEpisode';
import { resumePositionFor, usePodcastStore } from '../podcast/podcastStore';
import { applyResumePoint, clearResumePoint, consumeHold, setResumePoint } from '../connect/sessionHold';
import { sendJamIntent } from '../jam/jamClient';
import { canSyncToRoom, catchUpTarget, isLoadStillCurrent } from '../jam/jamPlaybackGuards';
import { reportPlayback } from '../diagnostics/playbackReports';
import { useMediaSession } from '../media-session/useMediaSession';
import { useHistoryStore } from '../stores/historyStore';
import { useJamStore } from '../stores/jamStore';
import { usePlayerStore } from '../stores/playerStore';
import { useQueueStore } from '../stores/queueStore';
import { useSettingsStore } from '../stores/settingsStore';
import { extendQueueWithRadio } from './playSongRadio';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { msg, t } from '../i18n/i18n';

const COMPLETION_THRESHOLD = 0.9;
// Far from the end nothing needs checking often (each wakeup costs a phone battery); near the end it must be tight so
// the next track starts on time.
const COMPLETION_POLL_MS = 2000;
const COMPLETION_POLL_NEAR_END_MS = 250;
const NEAR_END_WINDOW_SEC = 4;
// How long currentTime can sit completely frozen at/near the track's end before we
// treat it as stuck and force the same advance a native 'ended' event would have
// triggered. Some devices/streams just stop dead without ever firing 'ended' — this
// is what used to leave a track sitting there forever with the seek bar pinned at the
// end and nothing playing next.
const STALL_GRACE_MS = 4000;
// How long the AudioContext can sit non-'running' (sound genuinely not reaching the
// speakers) while we still think we're 'playing' before giving up on it ever recovering
// and moving on — much shorter than OVERRUN_GRACE_SEC since a legitimate brief
// suspend (screen lock/unlock) self-heals in under a second; this is specifically for
// the "resume() silently never works" dead end.
const SILENT_PLAYBACK_GRACE_MS = 8000;
// How long a track that's ALREADY been playing can sit rebuffering (status
// 'loading' again, not the initial load) before we treat it as a bad-connection
// stall and drop to low quality from the same position — see
// AudioEngine.reloadAtLowerQuality(). Long enough that a brief, normal rebuffer
// blip doesn't trigger a quality drop for no reason; short enough that someone
// on a genuinely struggling connection isn't left staring at a spinner for
// nearly as long as the original ~10-20s cold-resolve problem this exists to
// avoid recreating mid-song.
const REBUFFER_QUALITY_DROP_MS = 5000;
// A track that fails to load/play at all used to just sit there dead — the error
// toast explained why, but the queue never moved on like every other streaming app
// does when a track can't play. Capped so a genuine total outage doesn't rapid-fire
// through the whole queue in an instant.
const MAX_CONSECUTIVE_AUTO_SKIP = 3;
const RESTART_FROM_BEGINNING_THRESHOLD_SEC = 3;
// How far a Jam participant's own local position may drift from the room's
// last-known position before it's worth an audible seek to correct it — small
// drift is inaudible/expected (network jitter), so this avoids constant
// micro-seeking that would otherwise make playback feel jerky.
const JAM_DRIFT_THRESHOLD_SEC = 1.5;
const JAM_DRIFT_CHECK_MS = 2000;
// In a Jam, coalesce rapid track changes so a host skipping through the queue settles
// before starting the resolve/load, avoiding overlapping downloads and playback blips.
const JAM_COALESCE_MS = 280;
// Short enough to feel instant ("langsung play"), just long enough to avoid
// an audible click between tracks — no longer user-configurable.
const TRANSITION_FADE_SEC = 0.35;
// Once the queue is down to this many unplayed tracks, top it back up — keeps a
// radio-style queue flowing continuously (like any other streaming app) instead
// of ever visibly running out and stopping.
const EXTEND_QUEUE_THRESHOLD = 3;
// How many upcoming tracks to keep warm. Every one of them costs the backend a
// yt-dlp resolve (and, where the browser can hold blobs, a whole-file download) on
// a 1-vCPU VM, so this stays small: the next track is what matters, a second one is
// cheap insurance against a quick double-skip.
const PREFETCH_LOOKAHEAD = 2;
// Background warm-up only starts once the current track has been audibly playing for
// this long. It used to fire the instant the queue changed — i.e. at the exact moment
// the user had just tapped a song and was waiting on the backend, so the lookahead
// resolves queued up right beside (and delayed) the one that mattered.
const PREFETCH_SETTLE_MS = 4000;
// The track being played is only saved for next time after this much listening — enough to say the user actually
// wants it, late enough that the download doesn't compete with the lookahead for the backend.
const KEEP_PLAYING_AFTER_MS = 20_000;
// With the screen off or another app in front, a load that keeps failing is retried on this schedule (the last delay
// repeats) instead of the music stopping for good. A phone in the background loses its connection for stretches
// (Doze, Samsung's sleeping apps, a cell handover); skipping songs through such a stretch only burned through the
// queue, and after three the player gave up while nobody was looking.
const BACKGROUND_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

/**
 * Orchestration layer wiring queueStore/settingsStore to the AudioEngine and
 * MediaSession — the audio engine itself stays free of any knowledge of
 * Zustand or the queue, per the app's module boundaries.
 */
export function usePlaybackController() {
  const queue = useQueueStore((s) => s.queue);
  const order = useQueueStore((s) => s.order);
  const position = useQueueStore((s) => s.position);
  const repeatMode = useQueueStore((s) => s.repeatMode);
  const shuffle = useQueueStore((s) => s.shuffle);
  const advanceOnEnded = useQueueStore((s) => s.advanceOnEnded);
  const next = useQueueStore((s) => s.next);
  const previous = useQueueStore((s) => s.previous);
  const peekUpcoming = useQueueStore((s) => s.peekUpcoming);

  const dataSaver = useSettingsStore((s) => s.dataSaver);
  const volume = useSettingsStore((s) => s.volume);

  const setCurrentSongId = usePlayerStore((s) => s.setCurrentSongId);
  const setPlaybackStatus = usePlayerStore((s) => s.setPlaybackStatus);
  const playerError = usePlayerStore((s) => s.error);
  const recordHistory = useHistoryStore((s) => s.record);
  const { showToast } = useToast();

  // Jam mode: 'solo' means every effect/handler below behaves exactly as it
  // always has. While a Jam is active, transport/queue actions are redirected
  // to server intents instead of mutating local state directly — see the
  // gates inline below and useJamSync.ts for how the resulting broadcast state
  // comes back in.
  const jamRole = useJamStore((s) => s.role);
  const jamRoomId = useJamStore((s) => s.roomId);
  const jamClientId = useJamStore((s) => s.clientId);
  const jamIsCreator = useJamStore((s) => s.isCreator);
  const jamPlaybackMeta = useJamStore((s) => s.playbackMeta);
  // Non-null while this device is a remote for another (Connect): the controls below steer that device, and nothing
  // loads or sounds here. See connect/sessionSync.ts.
  const remoteRef = useConnectStore((s) => s.controllingRef);

  const engineState = useAudioEngine();
  const currentSong: Song | null = queue[order[position] ?? -1] ?? null;

  const loadedSongIdRef = useRef<string | null>(null);
  // True until the song-load effect below has run once — the run that sees whatever the previous session left in the queue.
  const firstLoadRunRef = useRef(true);
  const completedRef = useRef(false);
  // Guards against advancing twice for the same song — the stall watchdog and a
  // (possibly late) native 'ended' event could otherwise both fire for it.
  const advancedForSongIdRef = useRef<string | null>(null);
  const consecutiveErrorsRef = useRef(0);
  // The one song id that has already had its quiet automatic retry (see the error effect).
  const retriedSongIdRef = useRef<string | null>(null);
  const retryPendingRef = useRef(false);
  // The person paused this song (app, lock screen, keyboard) and hasn't asked to play since. A failure reported then is
  // not a song that broke while playing: iOS drops the media of an app paused in the background, and the element
  // reports an error when the app comes back. Treated like one (a retry with autoplay, then a skip to the next song),
  // it started music nobody asked for. Not set by pauses the person didn't make (Android's system pause, Bluetooth).
  // Holds where the song was at that pause: once iOS has let go of the media the element may read 0 again.
  const userPausedAtRef = useRef<number | null>(null);
  // Another song chosen is a wish to hear it: its own failures get the usual retry and skip.
  useEffect(() => {
    userPausedAtRef.current = null;
  }, [currentSong?.id]);
  // The song the server says YouTube will not let play here (private, removed, age-restricted without the backup
  // account): no retry, no "Coba lagi", no background retry loop, just the next song.
  const unplayableSongIdRef = useRef<string | null>(null);
  // The song just skipped because it failed, and when. Right after the skip the engine sync below can copy that song's
  // error once more under the newly selected song (from a render that still holds the old snapshot): without this, the
  // next song was taken for a failure of its own and reloaded ~0.8 s after it had started (an audible restart).
  const skippedAfterErrorRef = useRef<{ id: string; at: number } | null>(null);
  // Tracks which song id has already reached 'playing' at least once, and which
  // song id has already had its one allowed quality-drop attempt — both reset
  // implicitly by comparing against currentSong.id, so a new track always gets
  // a clean slate. See the rebuffer-quality-drop effect below.
  const hasPlayedSongIdRef = useRef<string | null>(null);
  const qualityDroppedSongIdRef = useRef<string | null>(null);
  // Guards the "tap to resume audio" prompt below so a still-blocked remote
  // play doesn't spam a fresh toast every time a heartbeat re-evaluates it.
  const jamPlayPromptShownRef = useRef(false);
  // Bumped every time a new track load begins. A load that was overtaken by a newer one still resolves normally, so its
  // completion handler compares against this before doing anything (seeking, reporting an error).
  const loadGenerationRef = useRef(0);
  // Stops the background recovery loop (see startBackgroundRecovery) while one runs.
  const recoveryRef = useRef<(() => void) | null>(null);
  const lastSongChangeAtRef = useRef(0);
  // Tracks how many upcoming songs should be forced into low quality (Data Saver)
  // after a network timeout or rebuffer to prevent consecutive failures.
  const autoDataSaverTracksRemainingRef = useRef(0);

  useEffect(() => {
    audioEngine.setVolume(volume);
  }, [volume]);

  // Off the tap path: see AudioEngine.prepare() for why building the graph on the first
  // tap made the first song of a session start late. Deferred a moment so it never
  // competes with the app's own first paint.
  useEffect(() => {
    const timeoutId = setTimeout(() => audioEngine.prepare(), 500);
    return () => clearTimeout(timeoutId);
  }, []);

  const stopBackgroundRecovery = useCallback(() => recoveryRef.current?.(), []);
  /**
   * Keeps trying `song` while the app is in the background (BACKGROUND_RETRY_DELAYS_MS), and at once when the network
   * or the screen comes back. Ends on success, on any other song or a user's play/pause, or once the app is in front
   * again and that attempt fails too (the person can see the error and act then).
   */
  const startBackgroundRecovery = useCallback(
    (song: Song, reason: string) => {
      if (recoveryRef.current) return;
      const startedAt = Date.now();
      reportPlayback('background_retry', `${reason} · ${song.name} · gagal beruntun ${consecutiveErrorsRef.current} · ${navigator.onLine ? 'online' : 'offline'}`, true);
      let attempt = 0;
      let busy = false;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        clearTimeout(timerId);
        window.removeEventListener('online', tryNow);
        document.removeEventListener('visibilitychange', tryNow);
        if (recoveryRef.current === stop) recoveryRef.current = null;
      };
      const schedule = () => {
        timerId = setTimeout(tryNow, BACKGROUND_RETRY_DELAYS_MS[Math.min(attempt, BACKGROUND_RETRY_DELAYS_MS.length - 1)]);
        attempt += 1;
      };
      function tryNow() {
        if (busy || recoveryRef.current !== stop) return;
        if (loadedSongIdRef.current !== song.id) return stop();
        busy = true;
        clearTimeout(timerId);
        const dataSaverNow = useSettingsStore.getState().dataSaver || autoDataSaverTracksRemainingRef.current > 0;
        audioEngine
          .loadTrack(song, { dataSaver: dataSaverNow, autoplay: true })
          .then(() => {
            stop();
            reportPlayback('background_recovered', `Pulih setelah ${attempt} percobaan, ${Math.round((Date.now() - startedAt) / 1000)} dtk · ${song.name}`);
          })
          .catch(() => {
            busy = false;
            if (recoveryRef.current !== stop) return;
            if (document.visibilityState === 'hidden') return schedule();
            stop();
            reportPlayback('background_failed', `Masih gagal saat app dibuka lagi, ${attempt} percobaan · ${song.name}`, true);
            setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Gagal memutar lagu ini.') });
          });
      }
      recoveryRef.current = stop;
      window.addEventListener('online', tryNow);
      document.addEventListener('visibilitychange', tryNow);
      schedule();
    },
    [setPlaybackStatus],
  );

  useEffect(() => {
    const isFirstRun = firstLoadRunRef.current;
    firstLoadRunRef.current = false;
    if (!currentSong) {
      loadedSongIdRef.current = null;
      setCurrentSongId(null);
      return;
    }
    if (loadedSongIdRef.current === currentSong.id) return;
    stopBackgroundRecovery();

    // The queue is persisted, so opening or refreshing the app finds last session's song here. It is shown, paused —
    // not loaded: no audio starts by itself and the server is not asked to resolve a song nobody chose this time. The
    // first play (see AudioEngine.deferStart) loads it; picking anything else discards it. Jam keeps its own flow.
    // The same applies to a song the account's session moved to on ANOTHER device (this one is its remote, or was told
    // about it while idle — connect/sessionHold.ts): shown here, sounding there.
    const solo = useJamStore.getState().role === 'solo';
    // Consumed whatever decides the hold below: left behind (it used to be skipped while this device was a remote), it
    // held the same song again much later, when the queue came round to it here.
    const putOnHold = solo && !isFirstRun && consumeHold(currentSong.id);
    const heldForSession = solo && !isFirstRun && (useConnectStore.getState().controllingRef !== null || putOnHold);
    if (solo && (isFirstRun || heldForSession)) {
      const restored = currentSong;
      if (heldForSession) {
        // Whatever this device still had going is no longer the session's song. Forgotten, too, so that coming back
        // to it later loads it afresh at the right spot instead of being mistaken for "already loaded".
        const status = audioEngine.getSnapshot().status;
        // Never meant to happen to the device that is playing; worth knowing about when it does where nobody sees it.
        if (document.visibilityState === 'hidden' && status !== 'idle' && status !== 'paused') {
          reportPlayback('session_hold', `Lagu berikutnya ditahan sesi akun saat app di background (status ${status}) · ${currentSong.name}`);
        }
        if (status === 'playing' || status === 'loading') {
          audioEngine.cancelPendingTransition();
          audioEngine.pause();
        }
        loadedSongIdRef.current = null;
      }
      setCurrentSongId(restored.id);
      if (!isEpisode(restored)) cacheSongs([restored]);
      audioEngine.deferStart(() => {
        // From here on it is an ordinary loaded track, so the next change crossfades instead of loading from idle.
        loadedSongIdRef.current = restored.id;
        completedRef.current = false;
        advancedForSongIdRef.current = null;
        return audioEngine
          .loadTrack(restored, {
            dataSaver: useSettingsStore.getState().dataSaver || autoDataSaverTracksRemainingRef.current > 0,
            autoplay: true,
            fadeInSec: 0.6,
          })
          .then(() => {
            applyResumePoint(restored.id);
            // An episode with no carried-over spot from another device continues where this account left it.
            if (isEpisode(restored) && audioEngine.getCurrentTime() < 2) seekToSavedEpisodePosition(restored.id);
          });
      });
      return;
    }
    // A song chosen and loaded the ordinary way starts from its top; a carry-on spot meant for a held one is stale now.
    clearResumePoint();

    const wasIdle = loadedSongIdRef.current === null;
    const previouslyLoadedId = loadedSongIdRef.current;
    loadedSongIdRef.current = currentSong.id;
    completedRef.current = false;
    advancedForSongIdRef.current = null;
    setCurrentSongId(currentSong.id);
    // Episodes stay out of the song cache: it feeds recently-played and the smart mixes.
    if (!isEpisode(currentSong)) cacheSongs([currentSong]);

    const song = currentSong;
    const generation = ++loadGenerationRef.current;
    const changedAt = Date.now();
    const inJam = useJamStore.getState().role !== 'solo';
    const isRapidJamChange = inJam && !wasIdle;
    lastSongChangeAtRef.current = changedAt;

    if (inJam) {
      // Abort any in-flight load immediately so a skipped song never continues buffering or plays out loud
      audioEngine.cancelPendingTransition();
    }

    const startLoad = () => {
      // In solo mode always autoplay (existing behavior, unchanged). In a Jam,
      // the very first track loaded from idle should only autoplay if the
      // room's canonical state already says something's playing — otherwise a
      // song added to an empty shared queue would audibly blip into playback
      // for an instant before the play/pause-sync effect below corrects it back
      // to paused.
      const jamStateAtLoad = useJamStore.getState();
      const shouldAutoplay = jamStateAtLoad.role === 'solo' ? true : (jamStateAtLoad.playbackMeta?.isPlaying ?? true);

      const effectiveDataSaver = dataSaver || autoDataSaverTracksRemainingRef.current > 0;

      // No timeout-triggered quality fallback on purpose. A slow *start* is almost always
      // the backend resolving a track it hasn't seen yet (or waiting its turn behind
      // another resolve), not a lack of bandwidth — 'low' is a separate cache entry that
      // needs its own fresh resolve, queued behind the one still running, so switching
      // to it made the wait longer, not shorter. Real bandwidth problems are handled
      // where they actually show up: a rebuffer mid-song (see the effect further down).
      // An episode is never crossfaded into or out of: a fade blends a story's first words with a song's last bar.
      const hardCut = wasIdle || isEpisode(song) || isEpisode(audioEngine.getCurrentSong());
      const action = hardCut
        ? audioEngine.loadTrack(song, { dataSaver: effectiveDataSaver, autoplay: shouldAutoplay, fadeInSec: 0.6 })
        : audioEngine.crossfadeTo(song, TRANSITION_FADE_SEC, { dataSaver: effectiveDataSaver });

      action
        .then(() => {
          // A newer load began meanwhile: this one was abandoned (it resolves normally when overtaken), and the audio
          // element that is audible now may still be the OLD track — seeking it would replay a skipped song.
          if (generation !== loadGenerationRef.current) return;
          // Episodes pick up where they were left (a retry after an error reloads from 0 too, so this covers it). In a
          // Jam the room's position decides, like for a song: the catch-up below.
          if (isEpisode(song) && useJamStore.getState().role === 'solo') {
            seekToSavedEpisodePosition(song.id);
            return;
          }
          // loadTrack/crossfadeTo always start at position 0 — a Jam participant
          // joining mid-song (or resyncing after a reconnect) needs an explicit
          // catch-up seek to the room's last-known position.
          const jamState = useJamStore.getState();
          if (jamState.role === 'solo') return;
          const meta = jamState.playbackMeta;
          if (!meta) return;
          if (!isLoadStillCurrent(song.id, audioEngine.getCurrentSong()?.id ?? null, useQueueStore.getState().currentSong()?.id ?? null)) return;
          // When a track starts fresh from position 0 in the room, don't seek during the first few seconds:
          // both participants are starting playback from 0:00, and seeking right at start flushes the buffer and causes
          // an audible stutter at the first second. Only seek if the room was already significantly underway.
          if (meta.positionSec === 0 && Date.now() - meta.lastUpdatedAtMs < 6000) return;
          const target = catchUpTarget(meta, Date.now(), audioEngine.getCurrentTime(), JAM_DRIFT_THRESHOLD_SEC, song.duration);
          if (target !== null) audioEngine.seek(target);
        })
        .catch((error: unknown) => {
          // Nobody is waiting on a load that was abandoned for a newer one — its failure is not this track's error.
          if (generation !== loadGenerationRef.current) return;
          const timedOut = error instanceof Error && error.message.includes('Timed out');
          setPlaybackStatus({
            isPlaying: false,
            isBuffering: false,
            error: timedOut ? msg('Koneksi lambat, lagu gagal dimuat.') : msg('Gagal memutar lagu ini.'),
          });
        });
    };

    if (!isRapidJamChange) {
      startLoad();
      return;
    }
    // The room changed song again right after the last change (a host skipping): let it settle, then load only the
    // song it settles on. The display already shows the new song; only the audio waits (~0.45s).
    let started = false;
    const timerId = setTimeout(() => {
      started = true;
      startLoad();
    }, JAM_COALESCE_MS);
    return () => {
      clearTimeout(timerId);
      // A load that never started must not be remembered as loaded (a re-run of this effect for the same song —
      // React's dev double-invoke — would otherwise skip it forever).
      if (!started) loadedSongIdRef.current = previouslyLoadedId;
    };
    // Intentionally keyed on the song id only: dataSaver should apply to the *next* transition, not retrigger this one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSong?.id]);

  // Shared by every "this track is done, move on" trigger below (native 'ended',
  // the stall watchdog, and the playback-error fallback) — whichever one reaches
  // it first for a given song owns the advance, exactly once.
  const runCompletionAdvance = useCallback(
    (song: Song) => {
      if (advancedForSongIdRef.current === song.id) return;
      advancedForSongIdRef.current = song.id;

      // An episode that ends goes on like a song does (2026-11), but into another episode, never into music or radio,
      // and without history (it would skew the music recommendations): first what the listener queued
      // (podcastStore.queue), else the pick made while it played (pickUpNext: the same show's next part, or YouTube's
      // up next). Falling asleep to a story is what the sleep timer's "Akhir episode ini" is for, and closing the
      // "Berikutnya" card stops after this one.
      if (isEpisode(song)) {
        const podcast = usePodcastStore.getState();
        podcast.markFinished(songToEpisode(song));
        // In a Jam the room's queue goes on, as after a song (and the room decides what is next, not this device's
        // own podcast queue).
        if (jamRole !== 'solo' && jamRoomId) {
          void sendJamIntent(jamRoomId, jamClientId, 'advance-on-ended', { songId: song.id });
          return;
        }
        if (podcast.sleep?.endOfEpisode) {
          podcast.setSleep(null);
          audioEngine.pause();
          return;
        }
        const queued = podcast.takeNextQueued();
        if (queued) {
          playEpisode(queued, [queued, ...usePodcastStore.getState().queue]);
          return;
        }
        const next = upNextFor(song.id);
        if (next) continueWithEpisode(next);
        else audioEngine.pause();
        return;
      }

      if (autoDataSaverTracksRemainingRef.current > 0) {
        autoDataSaverTracksRemainingRef.current -= 1;
      }

      recordHistory({
        songId: song.id,
        artistIds: song.artists.primary.map((artist) => artist.id),
        timestamp: Date.now(),
        completed: completedRef.current,
      });

      // In a Jam, every participant runs this same local watchdog — whichever
      // device's poll reaches the server first actually advances the shared
      // queue (the server dedupes by song id, see roomManager.applyIntent), so
      // this stays self-healing even if one device's timer lags. The server's
      // resulting broadcast is what actually moves this device's queueStore
      // forward (via useJamSync), not the local advanceOnEnded() call below.
      if (jamRole !== 'solo' && jamRoomId) {
        void sendJamIntent(jamRoomId, jamClientId, 'advance-on-ended', { songId: song.id });
        return;
      }

      const upcoming = advanceOnEnded();
      if (upcoming) return;

      // Rare fallback — the proactive top-up effect below should normally keep the
      // queue from ever actually running dry. Seeded from the song that just
      // finished (buildRadioQueue) rather than history-wide artist-affinity
      // scoring, so this stays consistent with how the rest of the radio queue
      // was built instead of picking a genre-inconsistent song right at the seam.
      // extendQueueWithRadio shares its in-flight lock with the proactive effect
      // below (and with playSongRadio's own initial build) — without that, two of
      // these could fire for the same seed at once, neither aware of the other's
      // still-in-flight candidates, and add the same song twice once both resolved.
      void extendQueueWithRadio(song);
    },
    [advanceOnEnded, recordHistory, jamRole, jamRoomId, jamClientId],
  );

  // Without this, a failed load (bad connection, yt-dlp/backend error, or a slow-network
  // timeout — the exact "internet jelek, lagunya cuma loading" case) just left the
  // buffering spinner disappear with zero explanation. Deliberately watches
  // usePlayerStore's error (not engineState.error / AudioEngine's own snapshot): the
  // timeout path never touches AudioEngine's snapshot at all — it only ever reaches
  // the user through the setPlaybackStatus call in the catch() above — so that's the
  // one field guaranteed to carry every failure mode, not just element-level ones.
  useEffect(() => {
    if (!playerError || !currentSong || recoveryRef.current) return;
    const songToRetry = currentSong;
    // Paused by the person: nothing plays and the queue stays. The song is set up to load again on the next play, from
    // where it stopped, the way last session's song waits on open (deferStart).
    if (userPausedAtRef.current !== null && jamRole === 'solo' && !remoteRef && audioEngine.getCurrentSong()?.id === songToRetry.id) {
      const positionSec = userPausedAtRef.current;
      reportPlayback('error_while_paused', `${playerError} · ${Math.round(positionSec)} dtk · ${songToRetry.name}`, true);
      audioEngine.deferStart(() => {
        setResumePoint(songToRetry.id, positionSec);
        return audioEngine
          .loadTrack(songToRetry, { dataSaver: useSettingsStore.getState().dataSaver || autoDataSaverTracksRemainingRef.current > 0, autoplay: true })
          .then(() => applyResumePoint(songToRetry.id));
      });
      setPlaybackStatus({ isPlaying: false, isBuffering: false, error: null });
      return;
    }
    // That stale copy: just after an error skip, for another song than the skipped one, while the engine itself reports
    // no error for this song. Honoured once and only for 2 s: a real failure of the new song either comes from the
    // engine (its own error, for this song) or is a load timeout, which takes far longer.
    const skipped = skippedAfterErrorRef.current;
    if (skipped && skipped.id !== songToRetry.id && Date.now() - skipped.at < 2000) {
      skippedAfterErrorRef.current = null;
      const live = audioEngine.getSnapshot();
      if (!(live.status === 'error' && audioEngine.getCurrentSong()?.id === songToRetry.id)) return;
    }
    // A timeout normally waits for the user's "Coba lagi" (see below). With the screen off or another app in front
    // there is nobody to tap it, and the music just stopped there for good — so in the background a timeout gets the
    // same treatment as any other failure: one quiet retry, then move on (capped, like every auto-skip).
    const isTimeout = playerError.includes('Koneksi lambat') && document.visibilityState !== 'hidden';

    // A failure that isn't a timeout (the element errored, the backend answered 502, the
    // connection dropped mid-file) is very often transient — retry the same track once,
    // quietly, before bothering the user or touching the queue.
    //
    // One failure reports itself twice with two different messages (the element's own
    // 'error' event, then loadTrack's rejection), so this effect runs twice for it: the
    // timer must not be tied to the effect (its cleanup would cancel the retry on the
    // second run), and the duplicate must be ignored while a retry is pending.
    //
    // First the server is asked why (2026-11): when YouTube will never let this song play here (private, removed,
    // age-restricted), a retry is pointless, so the same error comes back with a clearer message and goes straight to
    // the toast below. A "limited" ("not a bot") still gets the retry, as before 2026-11 (2026-11-17: skipping it left
    // listeners in silence over refusals that were brief, and the retry may go through the backup account). The check
    // runs alongside the usual 800 ms wait, so a plain failure retries no later than before.
    if (!isTimeout && retriedSongIdRef.current !== songToRetry.id) {
      retriedSongIdRef.current = songToRetry.id;
      retryPendingRef.current = true;
      const askedAt = Date.now();
      void fetchPlayability(songToRetry.id).then((verdict) => {
        if (loadedSongIdRef.current !== songToRetry.id) {
          retryPendingRef.current = false;
          return; // the user moved on to something else
        }
        if (verdict === 'unplayable') {
          retryPendingRef.current = false;
          unplayableSongIdRef.current = songToRetry.id;
          setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Lagu ini tidak bisa diputar karena dibatasi YouTube.') });
          return;
        }
        setTimeout(
          () => {
            retryPendingRef.current = false;
            if (loadedSongIdRef.current !== songToRetry.id) return; // the user moved on to something else
            audioEngine.loadTrack(songToRetry, { dataSaver, autoplay: true }).catch(() => {
              setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Gagal memutar lagu ini.') });
            });
          },
          Math.max(0, 800 - (Date.now() - askedAt)),
        );
      });
      return;
    }
    if (retryPendingRef.current) return;
    const unplayable = unplayableSongIdRef.current === songToRetry.id;

    // In the background (solo), a lost connection or a run of failures no longer ends the music: the same song keeps
    // being retried until it plays (startBackgroundRecovery). A connection problem never skips there, every next song
    // would hit the same wall, and a phone often can't tell it has lost its connection (onLine stays true through
    // Doze), so a second failure in a row counts as one too: one broken track is skipped, two in a row are the network.
    // A Jam keeps its own rules (the room decides what plays).
    if (document.visibilityState === 'hidden' && jamRole === 'solo' && !unplayable) {
      const connectionProblem = !navigator.onLine || playerError.includes('Koneksi lambat');
      if (connectionProblem || consecutiveErrorsRef.current >= 1) {
        startBackgroundRecovery(songToRetry, playerError);
        return;
      }
    }

    // The stored error stays Indonesian (it is matched on above and sent in reports); only the toast is translated.
    // A song YouTube will not allow here gets no "Coba lagi": every tap would fail the same way.
    showToast(
      t(playerError),
      unplayable
        ? { type: 'error' }
        : {
            type: 'error',
            action: {
              label: t('Coba lagi'),
              onClick: () => {
                audioEngine.loadTrack(songToRetry, { dataSaver, autoplay: true }).catch(() => {
                  setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Gagal memutar lagu ini.') });
                });
              },
            },
          },
    );

    // A timeout never skips: it says something about this connection, not about the track,
    // and the next track would just hit the same wall — that is how a slow start turned
    // into the queue racing through three songs, none of them ever playing. The toast
    // offers a retry instead.
    if (isTimeout) return;

    // A track that fails outright (even after the quiet retry above) used to just sit
    // there dead after the toast — nothing ever moved the queue on. Now it auto-skips
    // like every other streaming app does when a track can't play, capped at
    // MAX_CONSECUTIVE_AUTO_SKIP so a genuine total outage doesn't rapid-fire through the
    // whole queue instead of just failing visibly once.
    // An episode that fails is not "done": skipping would mark it heard. It stays, with its error, to be retried.
    // One that can never play is the exception: nothing would ever change about it.
    if (isEpisode(songToRetry) && !unplayable) return;
    if (consecutiveErrorsRef.current < MAX_CONSECUTIVE_AUTO_SKIP) {
      consecutiveErrorsRef.current += 1;
      // In a Jam an advance moves the queue for the whole room, so one member's bad
      // connection must never trigger it. A track that is genuinely broken fails for
      // everyone though, and would otherwise wedge the room forever — so the creator
      // alone (the server dedupes by song id) skips it.
      if (jamRole === 'solo' || jamIsCreator) {
        skippedAfterErrorRef.current = { id: songToRetry.id, at: Date.now() };
        runCompletionAdvance(songToRetry);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playerError, jamRole, jamIsCreator]);

  // Lookahead warm-up. Deliberately waits for the current track to be *playing* (see
  // PREFETCH_SETTLE_MS) and re-arms whenever the queue shape around it changes —
  // reorders, additions from search, radio auto-extend, a Jam edit from someone else —
  // so what's kept warm always matches whatever is actually coming next.
  //
  // Two different mechanisms, because the platforms differ:
  //  - browsers that can play a blob: URL (desktop/Android): download the next tracks
  //    into IndexedDB, one at a time, and only then point the spare <audio> element at
  //    the stored blob — the next track then starts with zero network.
  //  - iOS: blob: playback is unreliable there (see AudioCache), so the spare element
  //    natively preloads the next track over the network and only the tracks after it
  //    get the cheap resolve-only warm-up.
  //  - Android in the background: the same native preload as iOS. The blob route waits for a whole-file fetch(), and
  //    with the screen off or another app in front the phone throttles exactly that kind of page request (Doze,
  //    Samsung's sleeping apps): the spare element was then never pointed at the next song, and after a few songs one
  //    never got going. The browser's own media loader keeps working there. In front, Android keeps the blob route: a
  //    tap on next then starts with zero network, which a native preload (only partly buffered, then parked by the
  //    browser) can't match. Going to the background before the blob is ready starts the native preload on the spot.
  // The *current* track is never prefetched: its own <audio> element is already
  // downloading it, and a second full download of the same file just doubled the load.
  const isPlaying = engineState.status === 'playing';
  useEffect(() => {
    AudioCache.cancelBackground();
  }, [currentSong?.id]);
  useEffect(() => {
    // An episode plays alone (a queue of one): nothing to look ahead to.
    if (!currentSong || !isPlaying || isEpisode(currentSong)) return;
    let stopWatchingHidden = () => {};
    const timeoutId = setTimeout(() => {
      const preferLow = dataSaver || autoDataSaverTracksRemainingRef.current > 0;
      const upcoming = peekUpcoming(PREFETCH_LOOKAHEAD).filter((song) => song.id !== currentSong.id && !isEpisode(song));
      const [nextUp, ...later] = upcoming;
      if (!nextUp) return;

      // Only the next track is downloaded whole — a second full file costs the phone data and battery for a track
      // that may never play; the ones after it just get their resolve warmed (cheap, server-side).
      const nativeOnly = isAndroid && document.visibilityState === 'hidden';
      AudioCache.prefetchTracks(nativeOnly ? [] : [nextUp.id], preferLow);
      for (const song of later) prefetchAudioResolveOnly(song.id, preferLow ? 'low' : 'high');
      // The native preload below only resolves the track once Chrome actually lets the element load, which it often
      // doesn't in the background: warmed here, the change of song never waits on a cold yt-dlp run.
      if (nativeOnly) prefetchAudioResolveOnly(nextUp.id, preferLow ? 'low' : 'high');
      if (AudioCache.isSupported && !nativeOnly) {
        // The blob download below waits its turn in a one-at-a-time queue; warming the resolve right away means the
        // track is at worst a network-URL start (cache hit on the backend), never a cold yt-dlp run.
        prefetchAudioResolveOnly(nextUp.id, preferLow ? 'low' : 'high');
        let blobReady = false;
        void AudioCache.prefetchAndCache(nextUp.id, preferLow).then(() => {
          blobReady = true;
          return audioEngine.preloadNextTrack(nextUp, preferLow);
        });
        if (isAndroid) {
          const onHidden = () => {
            if (document.visibilityState === 'hidden' && !blobReady) void audioEngine.preloadNextTrack(nextUp, preferLow);
          };
          document.addEventListener('visibilitychange', onHidden);
          stopWatchingHidden = () => document.removeEventListener('visibilitychange', onHidden);
        }
      } else {
        void audioEngine.preloadNextTrack(nextUp, preferLow);
      }
    }, PREFETCH_SETTLE_MS);
    return () => {
      clearTimeout(timeoutId);
      stopWatchingHidden();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSong?.id, isPlaying, order, position, repeatMode, dataSaver]);

  useEffect(() => {
    if (!currentSong || !isPlaying) return;
    const timeoutId = setTimeout(() => {
      // A second download of the same file is real data and radio time on a phone: skip it when the browser says the
      // connection is metered (iOS doesn't expose this, so there it follows Data Saver only).
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection;
      if (connection?.saveData || connection?.type === 'cellular') return;
      if (isEpisode(currentSong)) return;
      const preferLow = dataSaver || autoDataSaverTracksRemainingRef.current > 0;
      if (dataSaver) return;
      AudioCache.keepPlaying(currentSong.id, preferLow);
    }, KEEP_PLAYING_AFTER_MS);
    return () => clearTimeout(timeoutId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSong?.id, isPlaying, dataSaver]);

  useEffect(() => {
    setPlaybackStatus({
      isPlaying: engineState.status === 'playing',
      isBuffering: engineState.status === 'loading',
      error: engineState.error,
    });
    // A successful load resets the failure streak — only *consecutive* failures should count.
    if (engineState.status === 'playing') {
      userPausedAtRef.current = null;
      consecutiveErrorsRef.current = 0;
      retriedSongIdRef.current = null;
      stopBackgroundRecovery();
    }
    // The engine's own current song, not just the selected one: on a tap the selection changes a render before the
    // engine does, while the OLD track is still 'playing' — that used to mark the new song as "already played", so a
    // slow first load was mistaken for a mid-song rebuffer and reloaded (at lower quality) into the wrong state.
    if (engineState.status === 'playing' && currentSong && audioEngine.getCurrentSong()?.id === currentSong.id) {
      hasPlayedSongIdRef.current = currentSong.id;
    }
  }, [engineState.status, engineState.error, currentSong, setPlaybackStatus, stopBackgroundRecovery]);

  // Mid-song rebuffer on a bad connection: status flips back to 'loading' (the
  // <audio> element's native 'waiting' event, see AudioEngine.bindElementEvents)
  // for a track that's already played at least once — as opposed to the very
  // same 'loading' status a track's *initial* load also reports, which
  // hasPlayedSongIdRef guards against reacting to here. Waits
  // REBUFFER_QUALITY_DROP_MS before acting so a normal brief stall doesn't
  // trigger it, and only ever fires once per song (qualityDroppedSongIdRef) —
  // if it's still struggling at low quality, there's nothing lower left to
  // fall back to, so the existing stall/error watchdogs take over as before.
  useEffect(() => {
    if (engineState.status !== 'loading' || !currentSong) return;
    if (hasPlayedSongIdRef.current !== currentSong.id) return;
    if (qualityDroppedSongIdRef.current === currentSong.id) return;
    if (dataSaver) return; // already the lowest tier — nothing left to drop to.
    if (isEpisode(currentSong)) return; // episodes always play the low tier

    const timeoutId = setTimeout(() => {
      qualityDroppedSongIdRef.current = currentSong.id;
      autoDataSaverTracksRemainingRef.current = 2; // start probation for upcoming tracks
      audioEngine.reloadAtLowerQuality().catch(() => {
        // Reported like any failed load (quiet retry, then move on). Swallowing it left the track stopped for good:
        // the stall watchdog only runs while the status says 'playing', which a failed reload never gets back to.
        if (loadedSongIdRef.current !== currentSong.id) return;
        setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Gagal memutar lagu ini.') });
      });
    }, REBUFFER_QUALITY_DROP_MS);
    return () => clearTimeout(timeoutId);
  }, [engineState.status, currentSong, dataSaver, setPlaybackStatus]);

  useEffect(() => {
    if (engineState.status !== 'playing' || !currentSong) return;
    const song = currentSong;
    let lastTime = audioEngine.getCurrentTime();
    let stalledSinceMs: number | null = null;
    let silentSinceMs: number | null = null;

    const check = () => {
      const time = audioEngine.getCurrentTime();

      // PRIMARY completion signal: currentTime has reached the song's own published
      // duration — trusted over the native 'ended' event or the browser's own internal
      // notion of "done". Confirmed by directly reading raw <audio> element values on a
      // real affected device (a temporary debug overlay) that iOS WebKit can badly
      // miscalculate a progressively-streamed MP4/M4A file's OWN duration — one measured
      // case had element.duration at EXACTLY 2x the track's real length. Since 'ended'
      // only fires once the browser reaches its OWN (wrong) internal duration, waiting
      // for it meant a genuinely-finished, already-silent track kept "playing" for up to
      // that same wrong multiple of its real length before ever advancing — this is what
      // used to show the seek bar still climbing minutes past a song that had already
      // ended. Reacting the instant currentTime crosses the verified-accurate metadata
      // duration, independent of whatever the browser itself believes, is what actually
      // closes that gap. Every watchdog below is for a genuinely different failure (stuck
      // mid-song, well before ever reaching this point).
      if (song.duration > 0 && time >= song.duration) {
        completedRef.current = true;
        runCompletionAdvance(song);
        return;
      }

      // An episode is only ever ended by reaching its end (above, or the native 'ended'). The watchdogs below end a
      // song that froze in its last 10%; for a three-hour episode that is the last 18 minutes of a story, and ending
      // it there would mark it heard. A stuck episode stays stuck and visible, to be resumed.
      if (isEpisode(song)) return;

      // AudioContext silent while we still think we're playing (sound genuinely not
      // reaching the speakers, mid-song) — see isAudioSilentWhilePlaying()'s own comment.
      if (audioEngine.isAudioSilentWhilePlaying()) {
        silentSinceMs ??= Date.now();
        if (Date.now() - silentSinceMs >= SILENT_PLAYBACK_GRACE_MS) {
          runCompletionAdvance(song);
          return;
        }
      } else {
        silentSinceMs = null;
      }

      const duration = audioEngine.getDuration();
      const nearEnd = duration > 0 && time / duration >= COMPLETION_THRESHOLD;
      if (nearEnd) completedRef.current = true;

      if (time !== lastTime) {
        lastTime = time;
        stalledSinceMs = null;
        return;
      }
      // currentTime frozen mid-song, before ever reaching song.duration above — a real
      // network stall already flips engineState.status to 'loading' (see the 'waiting'
      // element event), which tears this effect down via the guard above; a freeze that
      // happens while status still reads 'playing' is the genuinely-stuck case.
      if (!nearEnd) return;
      stalledSinceMs ??= Date.now();
      if (Date.now() - stalledSinceMs >= STALL_GRACE_MS) {
        runCompletionAdvance(song);
      }
    };
    let timerId: ReturnType<typeof setTimeout>;
    const tick = () => {
      check();
      const remaining = song.duration - audioEngine.getCurrentTime();
      const nearEnd = song.duration > 0 && remaining <= NEAR_END_WINDOW_SEC;
      timerId = setTimeout(tick, nearEnd ? COMPLETION_POLL_NEAR_END_MS : COMPLETION_POLL_MS);
    };
    timerId = setTimeout(tick, COMPLETION_POLL_MS);
    return () => clearTimeout(timerId);
  }, [engineState.status, currentSong, runCompletionAdvance]);

  useEffect(() => {
    if (engineState.status !== 'ended' || !currentSong) return;
    // The engine's status right now, not this render's: when the next track was already waiting in the spare element,
    // the song-load effect above swaps to it synchronously in this same commit, so the engine already holds the NEW
    // song while engineState here still says the old one ended. Read stale, that advanced a second time and skipped
    // the song that had just started (then loaded the one after it from the network, the fragile path with the
    // screen off).
    if (audioEngine.getSnapshot().status !== 'ended') return;
    if (audioEngine.getCurrentSong()?.id !== currentSong.id) return;
    runCompletionAdvance(currentSong);
  }, [engineState.status, currentSong, runCompletionAdvance]);

  // Keeps a radio-style queue flowing continuously — like Spotify/Apple Music's
  // autoplay — instead of it ever visibly running low and then stopping. Seeded
  // from the *last* song already in the queue (not the currently playing one),
  // so each extension continues the thread the queue was already following
  // rather than resetting the "similar to" anchor back to whatever's live now.
  useEffect(() => {
    // In a Jam, only the room's creator auto-extends the shared queue — purely
    // to avoid several devices independently topping it up with different
    // filler songs at once. Doesn't restrict anyone's actual control rights.
    if (jamRole !== 'solo' && !jamIsCreator) return;
    // Likewise the device that plays the account's session is the one that tops it up — never its remotes.
    if (remoteRef) return;
    if (order.length === 0) return;
    const remaining = order.length - position - 1;
    if (remaining > EXTEND_QUEUE_THRESHOLD) return;

    const lastQueueIndex = order[order.length - 1];
    const seedSong = queue[lastQueueIndex];
    if (!seedSong) return;
    // A queue of one episode would otherwise be "running low" at once and get songs "similar to" the story.
    if (isEpisode(seedSong) || queue.some((song) => isEpisode(song))) return;

    void extendQueueWithRadio(seedSong);
  }, [order, position, queue, jamRole, jamIsCreator, remoteRef]);

  // Jam mode: keep this device's actual play/pause state matched to the room's
  // last-known transport state (arrives via useJamSync -> jamStore.playbackMeta).
  // Solo mode never sets playbackMeta, so this is a no-op there.
  useEffect(() => {
    if (jamRole === 'solo' || !jamPlaybackMeta) return;
    const isPlayingNow = engineState.status === 'playing';
    if (jamPlaybackMeta.isPlaying && !isPlayingNow && engineState.status !== 'loading') {
      audioEngine.play().catch(() => {
        // A play triggered by another participant's action, arriving over SSE,
        // has no user gesture behind it on this device — browsers block that
        // outright (the same class of restriction MediaSession's own unlock()
        // trick exists to work around, just with no gesture at all to lean on
        // here). Ask for one explicit tap instead of silently staying paused;
        // guarded so a still-blocked heartbeat doesn't reshow this every cycle.
        if (jamPlayPromptShownRef.current) return;
        jamPlayPromptShownRef.current = true;
        showToast(t('Ketuk untuk lanjutkan audio Jam.'), {
          action: {
            label: t('Putar'),
            onClick: () => {
              void audioEngine.unlock();
              audioEngine.play().catch(() => {});
            },
          },
        });
      });
    } else if (!jamPlaybackMeta.isPlaying && isPlayingNow) {
      audioEngine.pause();
    }
    if (isPlayingNow) jamPlayPromptShownRef.current = false;
  }, [jamRole, jamPlaybackMeta, engineState.status, showToast]);

  // Jam mode: periodic drift correction — projects the room's position forward
  // by local wall-clock time elapsed since the last broadcast (no cross-device
  // clock sync needed) and nudges this device back in line only past a
  // tolerance, to avoid constant audible micro-seeking.
  useEffect(() => {
    if (jamRole === 'solo') return;
    const intervalId = setInterval(() => {
      const meta = useJamStore.getState().playbackMeta;
      if (!meta) return;
      // Only a track that is settled and is the room's current one may be nudged. During a transition the audible track
      // is the previous one, and "where the room is" is a position in the NEW track — seeking the old one there replays
      // the start of a song that has already been skipped.
      const engineSong = audioEngine.getCurrentSong();
      const roomSong = useQueueStore.getState().currentSong();
      if (!canSyncToRoom(engineSong?.id ?? null, roomSong?.id ?? null, audioEngine.getSnapshot().status)) return;
      if (meta.positionSec === 0 && Date.now() - meta.lastUpdatedAtMs < 6000) return;
      const target = catchUpTarget(meta, Date.now(), audioEngine.getCurrentTime(), JAM_DRIFT_THRESHOLD_SEC, roomSong?.duration ?? 0);
      if (target !== null) audioEngine.seek(target);
    }, JAM_DRIFT_CHECK_MS);
    return () => clearInterval(intervalId);
  }, [jamRole]);

  const handlePlay = useCallback(() => {
    stopBackgroundRecovery();
    userPausedAtRef.current = null;
    if (remoteRef) return remoteSetPlaying(true);
    if (jamRole !== 'solo' && jamRoomId) {
      void sendJamIntent(jamRoomId, jamClientId, 'play');
      return;
    }
    audioEngine.play().catch(() => {
      setPlaybackStatus({ isPlaying: false, isBuffering: false, error: msg('Gagal memutar lagu ini.') });
    });
  }, [setPlaybackStatus, jamRole, jamRoomId, jamClientId, remoteRef, stopBackgroundRecovery]);
  const handlePause = useCallback(() => {
    stopBackgroundRecovery();
    userPausedAtRef.current = audioEngine.getCurrentTime();
    if (remoteRef) return remoteSetPlaying(false);
    if (jamRole !== 'solo' && jamRoomId) {
      void sendJamIntent(jamRoomId, jamClientId, 'pause');
      return;
    }
    audioEngine.pause();
  }, [jamRole, jamRoomId, jamClientId, remoteRef, stopBackgroundRecovery]);
  const handleTogglePlay = useCallback(() => {
    stopBackgroundRecovery();
    const status = audioEngine.getSnapshot().status;
    userPausedAtRef.current = status === 'playing' || status === 'loading' ? audioEngine.getCurrentTime() : null;
    if (remoteRef) return remoteTogglePlay();
    if (jamRole !== 'solo' && jamRoomId) {
      void sendJamIntent(jamRoomId, jamClientId, 'toggle-play');
      return;
    }
    audioEngine.togglePlay();
  }, [jamRole, jamRoomId, jamClientId, remoteRef, stopBackgroundRecovery]);
  // An episode's next/previous (the lock screen's buttons, the mini player's swipe, Ctrl+arrows) are skips within it
  // instead: 15s either way.
  const skipEpisodeBy = useCallback(
    (deltaSec: number) => {
      const now = remoteRef ? remotePlayhead() : audioEngine.getCurrentTime();
      const target = Math.max(0, now + deltaSec);
      if (remoteRef) remoteSeek(target);
      // In a Jam a skip moves the room, like dragging the seek bar does: everyone stays at the same sentence.
      else if (jamRole !== 'solo' && jamRoomId) void sendJamIntent(jamRoomId, jamClientId, 'seek', { positionSec: target });
      else audioEngine.seek(target);
    },
    [remoteRef, jamRole, jamRoomId, jamClientId],
  );
  const handleNext = useCallback(() => {
    if (isEpisode(useQueueStore.getState().currentSong())) return skipEpisodeBy(EPISODE_SKIP_FORWARD_SEC);
    if (jamRole !== 'solo' && jamRoomId) {
      void sendJamIntent(jamRoomId, jamClientId, 'next');
      return;
    }
    next();
  }, [next, jamRole, jamRoomId, jamClientId, skipEpisodeBy]);
  // Skips stay plain queue moves while this device is a remote too: the mirrored queue moves (instantly, on screen
  // here) and the account session carries the move to the device that plays.
  const handlePrevious = useCallback(() => {
    if (isEpisode(useQueueStore.getState().currentSong())) return skipEpisodeBy(-EPISODE_SKIP_BACK_SEC);
    if (remoteRef) {
      if (remotePlayhead() > RESTART_FROM_BEGINNING_THRESHOLD_SEC) remoteSeek(0);
      else previous();
      return;
    }
    const restartInstead = audioEngine.getCurrentTime() > RESTART_FROM_BEGINNING_THRESHOLD_SEC;
    if (jamRole !== 'solo' && jamRoomId) {
      if (restartInstead) {
        void sendJamIntent(jamRoomId, jamClientId, 'seek', { positionSec: 0 });
      } else {
        void sendJamIntent(jamRoomId, jamClientId, 'previous');
      }
      return;
    }
    if (restartInstead) {
      audioEngine.seek(0);
      return;
    }
    previous();
  }, [previous, jamRole, jamRoomId, jamClientId, remoteRef, skipEpisodeBy]);
  const handleSeek = useCallback(
    (timeSec: number) => {
      if (remoteRef) return remoteSeek(timeSec);
      if (jamRole !== 'solo' && jamRoomId) {
        void sendJamIntent(jamRoomId, jamClientId, 'seek', { positionSec: timeSec });
        return;
      }
      audioEngine.seek(timeSec);
    },
    [jamRole, jamRoomId, jamClientId, remoteRef],
  );

  const setVolume = useSettingsStore((s) => s.setVolume);
  useKeyboardShortcuts({
    hasSong: currentSong !== null,
    onTogglePlay: handleTogglePlay,
    onNext: handleNext,
    onPrevious: handlePrevious,
    onSeekBy: (deltaSec) => {
      const duration = remoteRef ? (currentSong?.duration ?? 0) : audioEngine.getDuration();
      const target = Math.max(0, (remoteRef ? remotePlayhead() : audioEngine.getCurrentTime()) + deltaSec);
      handleSeek(duration > 0 ? Math.min(target, Math.max(0, duration - 1)) : target);
    },
    onVolumeBy: (delta) => {
      if (remoteRef) return;
      setVolume(useSettingsStore.getState().volume + delta);
    },
  });

  useMediaSession({
    song: currentSong,
    // 'loading' counts as "playing" here on purpose — every normal skip/crossfade now
    // passes through it (AudioEngine.crossfadeTo sets it immediately, see there), and
    // that's still squarely within the user's intent to keep playing, not a pause. The
    // lock-screen icon flipping to "paused" for that brief buffering window on every
    // single track change was exactly the "gak sinkron" the icon-mismatch reports were
    // about — treating loading as playing here is what a native player's lock-screen
    // widget does too, since intent and the button state are what matters, not the raw
    // buffer status other UI (the spinner) still keys off of unmodified. A load that stalls is the exception, see
    // STUCK_LOADING_MS in useMediaSession.
    status: engineState.status,
    onPlay: handlePlay,
    onPause: handlePause,
    onNext: handleNext,
    onPrevious: handlePrevious,
    onSeek: handleSeek,
  });

  return {
    currentSong,
    playbackState: engineState,
    repeatMode,
    shuffle,
    handlePlay,
    handlePause,
    handleTogglePlay,
    handleNext,
    handlePrevious,
    handleSeek,
    skipEpisodeBy,
  };
}

export const EPISODE_SKIP_BACK_SEC = 15;
// The same both ways (asked for): 15s back, 15s forward.
export const EPISODE_SKIP_FORWARD_SEC = 15;

/** Seeks the just-loaded episode to where this account left it (podcastStore), if anywhere worth resuming. */
function seekToSavedEpisodePosition(songId: string): void {
  const at = resumePositionFor(songId);
  if (at !== null && audioEngine.getCurrentSong()?.id === songId) audioEngine.seek(at);
}
