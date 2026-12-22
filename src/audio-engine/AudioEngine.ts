import type { Song } from '../api/types';
import { downloadManager } from '../downloads/downloadManager';
import { useSettingsStore } from '../stores/settingsStore';
import { resolveAudioUrl, songHlsUrl } from './bitrateResolver';
import { beginTrace, finishTrace, markTrace } from '../diagnostics/loadTraces';
import { AudioCache } from './AudioCache';
import { scheduleFadeIn, scheduleFadeOut, scheduleFadeTo, setGainImmediate } from './crossfade';
import type { AudioEngineListener, LoadTrackOptions, PlaybackState } from './types';
import { AudioEngineError } from './types';
import { reportPlayback } from '../diagnostics/playbackReports';
import { isAndroidDevice, isPageHidden, usesPlainMediaElements } from './platform';
import { msg } from '../i18n/i18n';
import { startBackgroundWatch } from '../diagnostics/backgroundWatch';

/**
 * A locally stored blob: URL to play `songId` from instead of hitting the network — a deliberate offline
 * download (checked first, and trusted even if local playback has looked flaky lately, since offline it's
 * the only copy that exists at all) or AudioCache's own opportunistic cache (which already gates itself on
 * the same "has this device proven blob: audio unreliable?" flag — see settingsStore.localAudioEnabled).
 * Null means "resolve the network URL instead."
 */
async function localUrlFor(songId: string, dataSaver: boolean): Promise<string | null> {
  const downloaded = await downloadManager.getBlobUrl(songId);
  if (downloaded) {
    if (useSettingsStore.getState().localAudioEnabled || !navigator.onLine) return downloaded;
    URL.revokeObjectURL(downloaded); // network works fine and blob playback has looked flaky lately — skip it
  }
  return AudioCache.get(songId, dataSaver);
}

const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
// iOS and Android (tablets included) play straight through <audio>, never through Web Audio — see platform.ts.
const playsPlainElements = typeof navigator !== 'undefined' && usesPlainMediaElements(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
export const isAndroid = typeof navigator !== 'undefined' && isAndroidDevice(navigator.userAgent, navigator.maxTouchPoints);

// Android only: how close to its end a track hands over to the next one already waiting in the spare element. Without
// the Web Audio crossfade the old track used to finish first and only then was the next one started, a moment of
// silence on every change. In the background that silence is exactly when Chrome and the phone (Samsung's sleeping
// apps, Doze) throttle the page hardest, and a few songs in the next start never happened. Starting it while the old
// one is still sounding keeps the page audible straight through. Slightly more than the ~250ms between 'timeupdate's.
const EARLY_HANDOFF_SEC = 0.3;
// Android only: a pause nobody in the app asked for, this close to the page going to the background, is the system
// stopping the music as the user left the app (seen on a Galaxy phone: Home, and the song stopped at once; on phones
// often as a burst of a dozen pauses in the first 2s, each answered by playing again). 5s and not 2s: on a tablet the
// burst ran just past 2s (reports "2 dtk setelah app ke background, dibiarkan") and the song stayed stopped. Still
// narrow on purpose: another app started later, a headphone unplug or a call must stay paused.
const SYSTEM_PAUSE_WINDOW_MS = 5000;
// A pause this close to an audio device change is a headphone/Bluetooth disconnect: never undone, the song would
// suddenly come out of the speaker.
const DEVICE_CHANGE_GUARD_MS = 1500;
// A run of system pauses is reported once, this long after its first pause, with how it ended (still playing or
// stopped). One report per pause used to fill the admin list with alarms for music that in fact kept going.
const PAUSE_INCIDENT_REPORT_MS = 15_000;
// Something the app did this shortly before a system pause is named in its report (a lead for what triggers them).
const PAUSE_CONTEXT_MS = 3000;

/** Android: one run of system pauses while in the background, see PAUSE_INCIDENT_REPORT_MS. */
interface PauseIncident {
  /** Ms after the page went to the background (negative: just before), at the first pause. */
  gapMs: number;
  pauses: number;
  autoResumed: number;
  autoRefused: string | null;
  /** 'playing' events while the incident was open: the ones the engine's own resumes don't explain came from elsewhere
   *  (Jam keeping in step with its room, another device, the notification's play button). */
  playingEvents: number;
  sawHidden: boolean;
  context: string[];
  song: string;
}

function formatGap(ms: number): string {
  const abs = Math.abs(ms);
  const amount = abs < 1000 ? `${abs} ms` : abs < 10_000 ? `${(abs / 1000).toFixed(1).replace('.', ',')} dtk` : `${Math.round(abs / 1000)} dtk`;
  return ms < 0 ? `${amount} sebelum` : `${amount} setelah`;
}
// Android, page hidden: how long before the end the spare element is nudged into actually buffering the next track (see
// warmSpareWhileHidden). Long enough for a slow resolve on the 1-vCPU server, short enough not to fetch a song early
// that a skip would throw away.
const WARM_SPARE_BEFORE_END_SEC = 20;

// Deliberately longer than the backend's own worst case (a 25s yt-dlp resolve timeout,
// see server/src/youtube/stream.ts): giving up on the client before the server does
// only abandons a resolve that was about to succeed. A slow-but-working load should
// keep spinning; only a genuinely dead one should ever hit this.
const CANPLAY_TIMEOUT_MS = 30000;

// How long the iOS whole-file fetch (see networkBlobFor) may take before the plain URL is tried instead.
const BLOB_START_TIMEOUT_MS = 20000;
// How long an iOS song's HLS playlist may take (it includes a cold yt-dlp resolve) before the whole-file fetch is tried.
const HLS_PLAYLIST_TIMEOUT_MS = 20000;

// How long pause/resume take to ramp the output, in seconds. Stopping an <audio>
// element mid-waveform can leave an audible click; ~90ms is below what reads as a
// delay but enough to land the ramp on silence. Only where a GainNode exists (not iOS,
// which bypasses Web Audio entirely — see ensureGraph).
const PAUSE_FADE_SEC = 0.09;
const RESUME_FADE_SEC = 0.06;

// HTMLMediaElement.HAVE_FUTURE_DATA — enough buffered to start playing.
const HAVE_FUTURE_DATA = 3;

/**
 * The next track starting while the screen is off / another app is in front. A browser in the background holds back
 * loading a media element that isn't playing (Chrome on Android parks it until the page is visible again), so waiting
 * for 'canplay' before play() could wait forever: the song after a few prefetched ones never got going and the music
 * just stopped. Asking for play() straight away marks it as wanted, so it loads and starts like the one before it.
 * In the foreground nothing changes (the usual canplay-then-play path). A refusal here is harmless: playWhenReady()
 * asks again once the element is ready.
 */
function startWhileHidden(element: HTMLMediaElement, isCurrent: () => boolean): () => void {
  // Also when the page goes to the background DURING the wait (a song tapped, then straight to the home screen): it
  // was visible when the source was set, so nothing asked for play() yet, and the load would sit parked until the
  // 30s timeout. Listens only while the caller waits; the returned function stops it.
  const start = () => {
    if (isPageHidden() && element.paused && isCurrent()) element.play().catch(() => {});
  };
  start();
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', start);
  return () => document.removeEventListener('visibilitychange', start);
}

function waitForEvent(target: HTMLMediaElement, event: 'canplay', timeoutMs: number): Promise<void> {
  // A track natively preloaded into the spare element (preloadNextTrack) has usually
  // already fired its one 'canplay' by the time it's swapped in — waiting for another
  // would just sit there until the timeout, turning an instant "next" into a stall.
  // (load() resets readyState to 0 synchronously, so this can't be a stale value from
  // a previous src.)
  if (target.readyState >= HAVE_FUTURE_DATA) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const onEvent = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AudioEngineError('Failed to load audio source.'));
    };
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AudioEngineError('Timed out waiting for audio to become playable.'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timeoutId);
      target.removeEventListener(event, onEvent);
      target.removeEventListener('error', onError);
    };
    target.addEventListener(event, onEvent, { once: true });
    target.addEventListener('error', onError, { once: true });
  });
}

/**
 * Singleton owner of the app's single AudioContext and its Web Audio graph.
 *
 * Graph: two parallel chains (audio element A/B) so a currently-playing track
 * and a newly-loading one can briefly overlap during crossfadeTo():
 *   <audio> A -> MediaElementAudioSourceNode -> GainNode A -\
 *                                                             -> destination
 *   <audio> B -> MediaElementAudioSourceNode -> GainNode B -/
 *
 * Per-frame data (current time) is read directly by callers via
 * getCurrentTime() — subscribe() only fires on coarse state transitions,
 * never on a timer, so consumers driving a seek bar do so through frameTicker
 * instead of triggering React re-renders every frame.
 */
class AudioEngine {
  private static instance: AudioEngine | null = null;

  private context: AudioContext | null = null;
  private elements: [HTMLAudioElement, HTMLAudioElement] | null = null;
  private gains: [GainNode | null, GainNode | null] | null = null;
  private activeIndex: 0 | 1 = 0;
  private volume = 1;
  private playbackRate = 1;
  /**
   * A track that is on screen but has deliberately not been loaded yet — the last song of the previous session, shown
   * paused when the app opens. The first play() (button, lock screen, another device, Jam) runs it; loading anything
   * else first discards it. Keeps a refresh from starting audio by itself or asking the server to resolve a song nobody
   * asked for.
   */
  private deferredStart: (() => Promise<void>) | null = null;
  private currentSong: Song | null = null;
  private preloadedUrl: string | null = null;
  /**
   * Which track the spare element was last pointed at by preloadNextTrack(). Identified
   * by song + quality rather than by URL: for a track stored in IndexedDB every
   * AudioCache.get() mints a *new* blob: URL, so a URL comparison never recognised the
   * element it had just preloaded and the "next" track was needlessly loaded again.
   */
  private preloaded: { songId: string; dataSaver: boolean } | null = null;
  private crossfadeTimeoutId: ReturnType<typeof setTimeout> | null = null;
  /**
   * Bumped by every loadTrack()/crossfadeTo() call and captured as `requestId`
   * at the start of each — checked again after every `await` before touching
   * shared state (activeIndex, gain nodes, scheduled fades/cleanup). Without
   * this, rapid repeated skips each started their own crossfade against the
   * *same* incoming element (since `this.activeIndex` hadn't been updated yet
   * by the still-in-flight earlier call), and every one of them raced to
   * completion — the loser could still schedule a fade-in and mark itself
   * "playing" moments after the winner already had, leaving two elements
   * audibly playing at once with neither ever cleanly stopped. A call that
   * finds its requestId stale simply bails out — the newest call is always
   * the sole authority over playback state.
   */
  private playRequestId = 0;
  /**
   * How many loadTrack()/crossfadeTo() calls are in flight. Both of them own the spare
   * <audio> element while they run (crossfadeTo loads the incoming track into it), and
   * preloadNextTrack() targets that very same element — so it must never touch it in
   * the middle of a transition, or it can overwrite the song the user just tapped with
   * the one queued after it.
   */
  private transitionsInFlight = 0;
  private blobFetch: AbortController | null = null;
  private pauseTimeoutId: ReturnType<typeof setTimeout> | null = null;

  private listeners = new Set<AudioEngineListener>();
  private snapshot: PlaybackState = { status: 'idle', duration: 0, error: null };
  private lifecycleRecoveryBound = false;
  private elementsPrimed = false;
  /** Elements this engine itself just paused, so the 'pause' event that follows isn't mistaken for the system's. */
  private ownPauses = new WeakSet<HTMLMediaElement>();
  /** Android: when the page last went to the background, and the last pause nobody in the app asked for. */
  private hiddenAt = 0;
  private systemPause: { element: HTMLMediaElement; at: number } | null = null;
  /** Android: the element that already handed over to the next track early (EARLY_HANDOFF_SEC), so it does so once. */
  private handedOff: HTMLMediaElement | null = null;
  /** Android: the spare src already nudged by warmSpareWhileHidden, so each preload is nudged once. */
  private warmedSpareSrc = '';
  /** When someone last asked this device to play (a tap on a song, play, a transfer); 0 = never. See markPlayIntent. */
  private playIntentAt = 0;
  /** Android: the run of system pauses being watched, reported once it settles (PAUSE_INCIDENT_REPORT_MS). */
  private pauseIncident: PauseIncident | null = null;
  /** Android: when a track last started loading, the spare was last warmed, a track last handed over early, and the
   *  audio output last changed. Read only to judge and describe a system pause. */
  private lastLoadAt = 0;
  private lastPreloadAt = 0;
  private lastWarmAt = 0;
  private lastHandoffAt = 0;
  private lastDeviceChangeAt = 0;

  static getInstance(): AudioEngine {
    if (!AudioEngine.instance) AudioEngine.instance = new AudioEngine();
    return AudioEngine.instance;
  }

  private constructor() {}

  private ensureGraph(): { context: AudioContext | null; elements: [HTMLAudioElement, HTMLAudioElement]; gains: [GainNode | null, GainNode | null] } {
    if (this.elements && this.gains) {
      return { context: this.context, elements: this.elements, gains: this.gains };
    }

    const AudioContextCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    // iOS WebKit and Android Chrome both break MediaElementAudioSourceNode in the background (iOS: random silence,
    // broken on screen lock; Android: the AudioContext is suspended once the screen is off or another app is in front,
    // which stopped the music). Both use raw <audio> tags instead — see platform.ts. Crossfading degrades to hard
    // cuts there, but background playback becomes stable.
    const context = playsPlainElements ? null : new AudioContextCtor();

    const makeChain = (): { element: HTMLAudioElement; gain: GainNode | null } => {
      const element = new Audio();
      element.preload = 'auto';
      element.crossOrigin = 'anonymous';
      element.setAttribute('playsinline', 'true');
      element.setAttribute('webkit-playsinline', 'true');
      // iOS Safari — especially in a standalone (Add to Home Screen) PWA — has a
      // long-standing WebKit bug where a MediaElementAudioSourceNode built from an
      // <audio> element that was never attached to the DOM produces total silence:
      // currentTime keeps advancing and the element reports "playing", but nothing
      // reaches the speakers. Keeping the element attached (off-screen, never
      // display:none — that alone can make Safari pause it) is the standing
      // workaround. Desktop/Android are unaffected either way.
      element.style.position = 'fixed';
      element.style.width = '0';
      element.style.height = '0';
      element.style.opacity = '0';
      element.style.pointerEvents = 'none';
      if (typeof document !== 'undefined') {
        document.body.appendChild(element);
      }

      if (!context) return { element, gain: null };

      const source = context.createMediaElementSource(element);
      const gain = context.createGain();
      gain.gain.value = 0;
      source.connect(gain);
      gain.connect(context.destination);
      return { element, gain };
    };

    const chainA = makeChain();
    const chainB = makeChain();

    this.context = context;
    this.elements = [chainA.element, chainB.element];
    this.applyPlaybackRate();
    this.gains = [chainA.gain, chainB.gain];

    AudioCache.warm();
    this.bindElementEvents(0, chainA.element);
    this.bindElementEvents(1, chainB.element);
    if (context) this.bindLifecycleRecovery(context);
    if (isAndroid) this.bindBackgroundRecovery();

    return { context, elements: this.elements, gains: this.gains };
  }

  private pauseElement(element: HTMLMediaElement): void {
    if (!element.paused) this.ownPauses.add(element);
    element.pause();
  }

  /** Android: see SYSTEM_PAUSE_WINDOW_MS. Either order counts, the pause can land just before or just after the page hides. */
  private bindBackgroundRecovery(): void {
    if (typeof document === 'undefined') return;
    startBackgroundWatch({
      isPlaying: () => this.snapshot.status === 'playing' && !!this.elements && !this.elements[this.activeIndex].paused,
      songName: () => this.currentSong?.name ?? '',
      positionSec: () => this.getCurrentTime(),
      element: () => this.elements?.[this.activeIndex] ?? null,
    });
    document.addEventListener('visibilitychange', () => {
      if (!isPageHidden()) return;
      this.hiddenAt = Date.now();
      // A pause that came just before the page hid (it stays at "just before", gapMs -1) now counts as a background one.
      if (this.pauseIncident) this.pauseIncident.sawHidden = true;
      this.resumeAfterSystemPause();
    });
    // Headphones or Bluetooth going away fire this; a pause right then is the system doing the right thing.
    navigator.mediaDevices?.addEventListener?.('devicechange', () => {
      this.lastDeviceChangeAt = Date.now();
    });
  }

  private resumeAfterSystemPause(): void {
    const pause = this.systemPause;
    if (!pause || !isPageHidden() || Math.abs(pause.at - this.hiddenAt) > SYSTEM_PAUSE_WINDOW_MS) return;
    // Once per pause: each new pause in a burst gets its own single answer, a pause outside the window none.
    this.systemPause = null;
    if (Math.abs(pause.at - this.lastDeviceChangeAt) < DEVICE_CHANGE_GUARD_MS) return;
    if (!this.elements || pause.element !== this.elements[this.activeIndex] || !pause.element.paused || pause.element.ended) return;
    const incident = this.pauseIncident;
    pause.element
      .play()
      .then(() => {
        if (incident) incident.autoResumed += 1;
      })
      .catch((error: unknown) => {
        if (incident) incident.autoRefused = error instanceof Error ? error.name : 'unknown';
      });
  }

  /** Android: counts a system pause into the current run, opening one (with what happened just before) if none is. */
  private notePauseIncident(): void {
    const now = Date.now();
    if (!this.pauseIncident) {
      const context: string[] = [];
      if (now - this.lastLoadAt < PAUSE_CONTEXT_MS) context.push('tepat setelah lagu dimuat');
      if (now - this.lastPreloadAt < PAUSE_CONTEXT_MS) context.push('tepat setelah lagu berikutnya disiapkan');
      if (now - this.lastWarmAt < PAUSE_CONTEXT_MS) context.push('tepat setelah pemanasan lagu berikutnya');
      if (now - this.lastHandoffAt < PAUSE_CONTEXT_MS) context.push('tepat setelah serah-terima lagu');
      if (now - this.lastDeviceChangeAt < DEVICE_CHANGE_GUARD_MS) context.push('perangkat audio berubah (headset/Bluetooth lepas?)');
      this.pauseIncident = {
        gapMs: isPageHidden() ? now - this.hiddenAt : -1,
        pauses: 0,
        autoResumed: 0,
        autoRefused: null,
        playingEvents: 0,
        sawHidden: isPageHidden(),
        context,
        song: this.currentSong?.name ?? '',
      };
      setTimeout(() => this.finishPauseIncident(), PAUSE_INCIDENT_REPORT_MS);
    }
    this.pauseIncident.pauses += 1;
  }

  private finishPauseIncident(): void {
    const incident = this.pauseIncident;
    this.pauseIncident = null;
    // Paused while in use and never left: a call or another app's sound in front of the user, not a background stop.
    if (!incident || !incident.sawHidden) return;
    const playing = this.snapshot.status === 'playing' && !!this.elements && !this.elements[this.activeIndex].paused;
    const fromElsewhere = Math.max(0, incident.playingEvents - incident.autoResumed);
    const resumedBy =
      [
        incident.autoResumed > 0 ? `otomatis ${incident.autoResumed}×` : '',
        fromElsewhere > 0 ? `dari luar (Jam/perangkat lain/notifikasi) ${fromElsewhere}×` : '',
        incident.autoRefused ? `ditolak (${incident.autoRefused})` : '',
      ]
        .filter(Boolean)
        .join(', ') || 'tidak dilanjutkan';
    const when = incident.gapMs < 0 && incident.gapMs > -SYSTEM_PAUSE_WINDOW_MS ? 'sesaat sebelum' : formatGap(incident.gapMs);
    const context = incident.context.length > 0 ? ` · ${incident.context.join(', ')}` : '';
    reportPlayback(
      playing ? 'system_pause_recovered' : 'system_pause_stopped',
      `Dijeda sistem ${incident.pauses}× (pertama ${when} app ke background) · dilanjutkan: ${resumedBy} · akhirnya: ${playing ? 'tetap diputar' : 'berhenti'}${context} · ${incident.song}`,
    );
  }

  /**
   * Android, page hidden. Chrome parks a preloaded element that isn't playing, so the next track sat half-loaded and the
   * early handover below (which needs it ready) never happened: the old song ran out, the new one only then started
   * loading, and in that silence the phone could freeze the page for good ("a few songs, then it stops"). Playing the
   * spare for a moment, muted, makes Chrome treat it as wanted and fill its buffer; it then goes back to 0:00, paused.
   * Muted, so nothing is ever heard; a muted play() needs no tap.
   */
  private warmSpareWhileHidden(element: HTMLAudioElement): void {
    if (!this.elements || !this.preloaded || !isPageHidden() || this.snapshot.status !== 'playing') return;
    const spare = this.elements[this.activeIndex === 0 ? 1 : 0];
    if (!spare.src || spare.src === this.warmedSpareSrc || spare.src.startsWith('blob:') || spare.error || !spare.paused) return;
    if (spare.readyState >= HAVE_FUTURE_DATA) return;
    const end = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : (this.currentSong?.duration ?? 0);
    const remaining = end - element.currentTime;
    if (!(end > 0) || remaining > WARM_SPARE_BEFORE_END_SEC || remaining < 1) return;
    this.warmedSpareSrc = spare.src;
    this.lastWarmAt = Date.now();
    spare.muted = true;
    spare
      .play()
      .then(() => {
        // Already handed over meanwhile: it is the current song now, so it just keeps playing, audibly.
        if (this.elements?.[this.activeIndex] !== spare) {
          this.pauseElement(spare);
          spare.currentTime = 0;
        }
      })
      .catch(() => {})
      .finally(() => {
        spare.muted = false;
      });
  }

  /** Android: see EARLY_HANDOFF_SEC. Reports the track as ended while it still sounds, once the next one is ready to go. */
  private handOffEarly(element: HTMLAudioElement): void {
    const song = this.currentSong;
    if (!song || !this.elements) return;
    const end = Math.min(song.duration > 0 ? song.duration : Infinity, Number.isFinite(element.duration) && element.duration > 0 ? element.duration : Infinity);
    if (!Number.isFinite(end)) return;
    if (element.currentTime < end - EARLY_HANDOFF_SEC - 1) {
      if (this.handedOff === element) this.handedOff = null; // played again or sought back: may hand over again
      return;
    }
    if (this.handedOff === element || this.snapshot.status !== 'playing' || element.currentTime < end - EARLY_HANDOFF_SEC) return;
    // Only with the next track already sitting ready in the spare element: otherwise the swap would wait on the
    // network anyway, and cutting the old track short would just move the silence earlier.
    const spare = this.elements[this.activeIndex === 0 ? 1 : 0];
    if (!this.preloaded || !spare.src || spare.error || (spare.readyState < HAVE_FUTURE_DATA && !spare.src.startsWith('blob:'))) return;
    this.handedOff = element;
    this.lastHandoffAt = Date.now();
    this.updateSnapshot({ status: 'ended' });
  }

  /**
   * Mobile browsers (esp. Android Chrome) routinely suspend the AudioContext
   * when the screen locks or the tab is backgrounded — the <audio> element
   * keeps advancing currentTime and reports "playing", but the Web Audio graph
   * produces silence until context.resume() is called again. Nothing else in
   * the app calls resume() outside of user-gesture entry points, so without
   * this the track goes silent on screen-lock and never recovers on its own.
   * This only restarts the *graph*, never the element itself, so it can never
   * override a real user pause.
   */
  private bindLifecycleRecovery(context: AudioContext): void {
    if (this.lifecycleRecoveryBound) return;
    this.lifecycleRecoveryBound = true;

    // Tried debouncing this resume call (waiting ~400ms before resuming, to avoid
    // fighting iOS's own lock-screen suspend transition and the brief click that
    // caused) — made things measurably worse on a real device: instead of a
    // sub-second click, playback now had a full ~1s audible PAUSE on every lock
    // before continuing. Reverted to resuming immediately; the small click this
    // was meant to avoid is the lesser problem of the two.
    const resumeIfPlaying = () => {
      if (this.snapshot.status === 'playing' && context.state !== 'running') {
        context.resume().catch(() => {
          // Resume can be rejected outside a user gesture on some browsers — the
          // next play()/unlock() call (always gesture-bound) will retry.
        });
      }
    };

    context.addEventListener('statechange', resumeIfPlaying);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', resumeIfPlaying);
    }
  }

  private bindElementEvents(index: 0 | 1, element: HTMLAudioElement): void {
    const isActive = () => this.activeIndex === index;

    // Timeline for Settings -> Diagnostik. Deliberately NOT gated by isActive(): while a
    // track is being loaded into the spare element it isn't the active one yet.
    for (const stage of ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'error'] as const) {
      element.addEventListener(stage, () => markTrace(stage, element));
    }
    for (const starved of ['waiting', 'stalled'] as const) {
      element.addEventListener(starved, () => markTrace('waiting', element));
    }

    element.addEventListener('waiting', () => {
      if (!isActive()) return;
      this.updateSnapshot({ status: 'loading' });
    });
    element.addEventListener('playing', () => {
      if (!isActive()) return;
      if (this.pauseIncident) this.pauseIncident.playingEvents += 1;
      this.updateSnapshot({ status: 'playing', error: null });
    });
    element.addEventListener('loadstart', () => {
      if (isActive()) this.lastLoadAt = Date.now();
      else this.lastPreloadAt = Date.now();
    });
    element.addEventListener('pause', () => {
      const ownPause = this.ownPauses.delete(element);
      if (!isActive()) return;
      const wasPlaying = this.snapshot.status === 'playing';
      if (this.snapshot.status !== 'ended') this.updateSnapshot({ status: 'paused' });
      if (isAndroid && !ownPause && wasPlaying && !element.ended) {
        this.systemPause = { element, at: Date.now() };
        this.notePauseIncident();
        this.resumeAfterSystemPause();
      }
    });
    element.addEventListener('timeupdate', () => {
      if (isAndroid && isActive()) {
        this.warmSpareWhileHidden(element);
        this.handOffEarly(element);
      }
    });
    element.addEventListener('ended', () => {
      if (!isActive()) return;
      // A crossfade already in flight (status 'loading') means this element is the OUTGOING
      // track of a transition already triggered for a different song — `isActive()` alone
      // doesn't catch this because activeIndex/currentSong only swap to the new track once its
      // own 'canplay'+play() resolves (crossfadeTo), which can take long enough for this old
      // element to reach its real end first. Reporting 'ended' here got read as "the NEW
      // current song just finished" by usePlaybackController's auto-advance effect, skipping
      // an extra song in the queue every time a song ended on its own instead of via a manual
      // next click (manual next tears the old element down before it can ever fire 'ended').
      if (this.snapshot.status === 'loading') return;
      this.updateSnapshot({ status: 'ended' });
    });
    element.addEventListener('error', () => {
      if (!isActive()) return;
      this.updateSnapshot({ status: 'error', error: msg('Terjadi kesalahan saat memutar: sumber audio tidak tersedia.') });
    });
    element.addEventListener('loadedmetadata', () => {
      if (!isActive()) return;
      // Prefer the song's own published duration (from search/trending metadata) over the
      // browser's element.duration — see the note above updateSnapshot's duration writes in
      // loadTrack() for why the browser's own estimate can't be trusted here.
      this.updateSnapshot({ duration: this.currentSong?.duration || element.duration || this.snapshot.duration });
    });
  }

  private updateSnapshot(partial: Partial<PlaybackState>): void {
    this.snapshot = { ...this.snapshot, ...partial };
    this.listeners.forEach((listener) => listener(this.snapshot));
  }

  /**
   * Builds the audio graph (AudioContext, both <audio> elements) ahead of the first tap.
   * `new AudioContext()` opens the audio device, which was measured blocking the main
   * thread for ~1s on its first call — and it used to happen lazily inside the very first
   * click, so the first song of every session sat there doing nothing before it even
   * requested any audio. Creating it is allowed without a user gesture (it just starts out
   * 'suspended'; unlock() still resumes it inside the real tap), so this is safe to run
   * during idle time right after the app opens.
   */
  prepare(): void {
    this.ensureGraph();
  }

  /**
   * Must be called synchronously at the very top of the first play-button click
   * handler (iOS/Chrome autoplay policy).
   *
   * Also "primes" the INACTIVE crossfade element — iOS Safari tracks user-activation
   * per <audio> element: once .play() has been invoked on a given element inside a
   * real gesture (even if that call fails, e.g. because src is still empty here),
   * that SAME element is allowed to be started programmatically later, outside a
   * gesture. Without this, the second element — the one crossfadeTo() alternates
   * onto for every other skip — had never been played from within a gesture, so iOS
   * silently refused .play() on it when triggered from a MediaSession action handler
   * (a lock-screen next/previous tap), which is not always treated as a qualifying
   * gesture on its own. That silent refusal is what looked like "lock-screen skip
   * does nothing".
   *
   * Deliberately does NOT touch the currently-ACTIVE element (elements[activeIndex]):
   * that one is about to be gesture-activated anyway, by the real loadTrack() call
   * this same click triggers moments later (see playSongRadio/playSongList — unlock()
   * runs fire-and-forget, unawaited, immediately before the real song load). An
   * earlier version primed both elements unconditionally and tried to detect the
   * race with a src-unchanged check before cleaning up — that check wasn't reliable
   * enough: priming's own play()/pause()/load() sequence could still land on the
   * active element while the real load was setting it up, silently pausing playback
   * moments after it started ("klik lagu, play sebentar, lalu stop") — reproduced on
   * both mobile and desktop, not an iOS-only issue. Simply never touching the active
   * element removes the race entirely instead of trying to detect it after the fact.
   *
   * Only done once (elementsPrimed): the per-element activation this grants persists
   * for the element's lifetime, and unlock() itself is called on every single song
   * pick (see playSongRadio/playSongList).
   */
  async unlock(): Promise<void> {
    this.markPlayIntent();
    const { context, elements } = this.ensureGraph();
    if (context && context.state === 'suspended') {
      await context.resume();
    }
    if (this.elementsPrimed) return;
    this.elementsPrimed = true;
    const inactiveElement = elements[this.activeIndex === 0 ? 1 : 0];
    try {
      await inactiveElement.play();
    } catch {
      // Nothing to play yet (empty src) is the expected case here — the point of
      // this call was only to register user-activation on the element, not to
      // actually play anything.
    }
    this.pauseElement(inactiveElement);
    inactiveElement.currentTime = 0;
  }

  /**
   * Someone asked THIS device to play (unlock() on every song tap, play(), a transfer from another device). Reported to
   * the account's other devices as an age (see ConnectBridge), so the server can tell a new start from a phone that
   * merely woke up still "playing" from long ago. Automatic starts (the next song, a retry) deliberately don't count.
   */
  markPlayIntent(): void {
    this.playIntentAt = Date.now();
  }

  /** Milliseconds since markPlayIntent(), or null if nobody ever asked this device to play. */
  getPlayIntentAgeMs(): number | null {
    return this.playIntentAt > 0 ? Math.max(0, Date.now() - this.playIntentAt) : null;
  }

  /** See `deferredStart`. */
  deferStart(start: () => Promise<void>): void {
    this.deferredStart = start;
  }

  async loadTrack(song: Song, options: LoadTrackOptions = {}): Promise<void> {
    this.deferredStart = null;
    this.transitionsInFlight += 1;
    try {
      await this.loadTrackImpl(song, options);
    } catch (error) {
      finishTrace(error instanceof Error && error.message.includes('Timed out') ? 'timeout' : 'error');
      throw error;
    } finally {
      this.transitionsInFlight -= 1;
    }
  }

  private async loadTrackImpl(song: Song, options: LoadTrackOptions): Promise<void> {
    const requestId = ++this.playRequestId;
    const tapAt = Date.now();
    this.blobFetch?.abort();
    this.cancelPendingPause();
    const { context, elements, gains } = this.ensureGraph();
    if (context && context.state === 'suspended') await context.resume();
    if (requestId !== this.playRequestId) return; // superseded while the context was resuming

    const dataSaver = options.dataSaver ?? false;
    const inactiveIndex = this.activeIndex === 0 ? 1 : 0;
    const usePreload = this.hasUsablePreload(song, dataSaver, elements[inactiveIndex]);
    const networkUrl = resolveAudioUrl(song.id, dataSaver);
    let url = '';
    if (!usePreload) {
      this.dropStalePreload(song);
      // Never the whole-file fetch for an episode: on iOS that would pull 50-200MB into memory before the first sound.
      url = (await localUrlFor(song.id, dataSaver)) ?? (song.kind === 'episode' ? null : await this.iosSongStartUrl(song.id, dataSaver, requestId)) ?? networkUrl;
      if (requestId !== this.playRequestId) {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        return; // a newer request took over while the file was being fetched
      }
    }

    this.cancelPendingCrossfade();
    this.currentSong = song;
    const element = elements[this.activeIndex];
    const gain = gains[this.activeIndex];

    this.updateSnapshot({ status: 'loading', duration: song.duration, error: null });
    if (gain && context) {
      setGainImmediate(gain, context, options.fadeInSec ? 0 : this.volume);
    } else {
      element.volume = this.volume;
    }

    // If we've already natively preloaded this exact URL into the inactive element,
    // we should have theoretically swapped activeIndex and just played it (handled
    // via crossfadeTo usually). But if loadTrack is called instead, and we happen
    // to have it preloaded in the ACTIVE element (rare, but possible if preloadedUrl
    // matched and we swapped), we just play it.
    // However, preloadNextTrack explicitly preloads into the INACTIVE element.
    // So if it's in the inactive element, loadTrack should just swap.
    // Wait, loadTrack does a hard cut using the *currently active* element.
    // If it's preloaded in the inactive element, we should just use that element!
    if (usePreload) {
      const oldActiveIndex = this.activeIndex;
      this.activeIndex = inactiveIndex;
      this.preloadedUrl = null;
      this.preloaded = null;
      const oldElement = elements[oldActiveIndex];
      let oldReleased = false;
      const releaseOld = () => {
        if (oldReleased) return;
        oldReleased = true;
        this.pauseElement(oldElement);
        const oldSrc = oldElement.src;
        oldElement.removeAttribute('src');
        oldElement.load();
        if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
      };
      // Android, early handover (EARLY_HANDOFF_SEC): the old track is still sounding its last fraction of a second. It is
      // let finish until the new one is actually playing, so the page is never silent in between, the moment a phone
      // in the background is most likely to freeze it. Elsewhere the old one stops at once, as before.
      if (!(isAndroid && !oldElement.paused && !oldElement.ended)) releaseOld();
      // Use the newly active one
      const newElement = elements[this.activeIndex];
      newElement.muted = false; // in case a warm-up (warmSpareWhileHidden) was still under way
      const newGain = gains[this.activeIndex];
      beginTrace(song, dataSaver ? 'low' : 'high', newElement, true);
      if (newGain && context) {
        setGainImmediate(newGain, context, options.fadeInSec ? 0 : this.volume);
      } else {
        newElement.volume = this.volume;
      }

      try {
        const stopStarting = options.autoplay !== false ? startWhileHidden(newElement, () => requestId === this.playRequestId) : () => {};
        try {
          await this.waitWithBlobFallback(newElement, networkUrl, requestId);
        } finally {
          stopStarting();
        }
        if (requestId !== this.playRequestId) return;
        this.updateSnapshot({ duration: song.duration || newElement.duration });

        if (options.autoplay !== false) {
          await this.playWhenReady(newElement, requestId);
          if (requestId !== this.playRequestId) return;
          if (options.fadeInSec && newGain && context) {
            scheduleFadeIn(newGain, context, this.volume, options.fadeInSec);
          } else if (newGain && context) {
            setGainImmediate(newGain, context, this.volume);
          } else {
            newElement.volume = this.volume;
          }
        } else {
          this.updateSnapshot({ status: 'paused' });
        }
      } finally {
        releaseOld();
      }
      return;
    }

    this.preloadedUrl = null;
    this.preloaded = null;
    beginTrace(song, dataSaver ? 'low' : 'high', element, false, tapAt);
    const oldSrc = element.src;
    if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
    await this.loadElementWithFallback(element, url, networkUrl, requestId, options.autoplay !== false);
    if (requestId !== this.playRequestId) return; // a newer request claimed this element meanwhile

    // Deliberately song.duration first, not element.duration: browsers can badly
    // mis-estimate duration for a progressively range-requested MP4/M4A stream —
    // exactly what this app streams — when the container's duration metadata
    // isn't at the front of the file, sometimes overshooting by minutes. The
    // song's published duration (from search/trending metadata, describing the
    // very same video) is the trustworthy value; element.duration is only a
    // last-resort fallback when metadata itself is missing.
    this.updateSnapshot({ duration: song.duration || element.duration });

    if (options.autoplay !== false) {
      await this.playWhenReady(element, requestId);
      if (requestId !== this.playRequestId) return;
      if (options.fadeInSec && gain && context) {
        scheduleFadeIn(gain, context, this.volume, options.fadeInSec);
      } else if (gain && context) {
        setGainImmediate(gain, context, this.volume);
      } else {
        element.volume = this.volume;
      }
    } else {
      // Without this, a track loaded with autoplay explicitly withheld (used
      // when a caller — currently only Jam sync, joining/receiving a track
      // change while the room itself isn't playing yet — wants it ready but
      // not sounding) left status stuck at 'loading' forever, since nothing
      // else in this method updates it when the play() branch above is
      // skipped. bindElementEvents' own 'pause'/'playing' listeners only fire
      // on actual play()/pause() calls, not on a load that never played.
      this.updateSnapshot({ status: 'paused' });
    }
  }

  /**
   * Emergency fallback for a mid-song rebuffer on a bad connection: reloads the
   * *currently playing* track at low quality (smaller/cheaper to buffer) from
   * wherever it stalled, instead of leaving the user stuck waiting on the
   * original high-quality stream. Deliberately reuses the same active element
   * rather than crossfading to the other one — this is a same-song emergency
   * recovery, not a track change, and reusing crossfadeTo's dual-element
   * machinery here would risk reintroducing the exact race conditions its own
   * comments describe fighting off. A brief silent gap during the reload is an
   * accepted trade — the alternative is staying stuck buffering indefinitely.
   * One-directional on purpose: never auto-upgrades back to high quality mid-
   * song, since seamlessly detecting "the connection recovered" and swapping
   * back without a glitch is a much harder problem than degrading once when
   * things are already visibly broken.
   */
  async reloadAtLowerQuality(): Promise<void> {
    const song = this.currentSong;
    if (!song || !this.elements) return;

    const requestId = ++this.playRequestId;
    const { context, elements, gains } = this.ensureGraph();
    const element = elements[this.activeIndex];
    const gain = gains[this.activeIndex];
    const resumeAt = element.currentTime;
    const wasPlaying = !element.paused;

    this.updateSnapshot({ status: 'loading' });
    const networkUrl = resolveAudioUrl(song.id, true);
    const url = (await localUrlFor(song.id, true)) ?? networkUrl;

    const oldSrc = element.src;
    if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
    // Passing wasPlaying lets a reload in the background start the element straight away (startWhileHidden); without
    // it the reloaded element sat paused, parked by the browser, until the timeout, and the music just stopped. The
    // #t= fragment makes that early start begin at the old spot instead of replaying the song's opening. Never on a
    // blob: URL, whose revokeObjectURL() later must see the exact URL it was created as.
    const startAt = resumeAt > 1 && !url.startsWith('blob:') ? `#t=${resumeAt.toFixed(1)}` : '';
    await this.loadElementWithFallback(element, url + startAt, networkUrl, requestId, wasPlaying);
    if (requestId !== this.playRequestId) return; // superseded by a real track change meanwhile

    if (element.currentTime < resumeAt - 1) element.currentTime = resumeAt;
    if (wasPlaying) {
      await element.play();
      if (requestId !== this.playRequestId) return;
      if (gain && context) {
        setGainImmediate(gain, context, this.volume);
      } else {
        element.volume = this.volume;
      }
    }
  }

  async play(): Promise<void> {
    this.markPlayIntent();
    if (this.deferredStart) {
      const start = this.deferredStart;
      this.deferredStart = null;
      // Same as every tap that starts a song: prime the elements inside this gesture, then load and play.
      void this.unlock();
      return start();
    }
    const { context, elements, gains } = this.ensureGraph();
    if (context && context.state === 'suspended') await context.resume();
    const element = elements[this.activeIndex];
    const gain = gains[this.activeIndex];
    const wasFadingOut = this.pauseTimeoutId !== null;
    this.cancelPendingPause();
    if (gain && context && (element.paused || wasFadingOut)) {
      // Resuming from a pause (or from the middle of its fade-out): ramp up from
      // wherever the output currently is instead of snapping to full volume.
      if (element.paused) setGainImmediate(gain, context, 0);
      scheduleFadeTo(gain, context, this.volume, RESUME_FADE_SEC);
    }
    await element.play();
  }

  pause(): void {
    if (!this.elements) return;
    const element = this.elements[this.activeIndex];
    const gain = this.gains?.[this.activeIndex];
    const context = this.context;
    this.cancelPendingPause();
    // No fade when there's nothing audible to fade (iOS has no GainNode), the element
    // is already stopped, or the page is hidden — timers are throttled in the
    // background, and a lock-screen pause has to take effect at once.
    if (!gain || !context || element.paused || (typeof document !== 'undefined' && document.hidden)) {
      this.pauseElement(element);
      return;
    }
    scheduleFadeOut(gain, context, PAUSE_FADE_SEC);
    // The button flips right away; the element itself stops once the ramp has landed.
    this.updateSnapshot({ status: 'paused' });
    this.pauseTimeoutId = setTimeout(() => {
      this.pauseTimeoutId = null;
      this.pauseElement(element);
    }, PAUSE_FADE_SEC * 1000 + 10);
  }

  private cancelPendingPause(): void {
    if (this.pauseTimeoutId !== null) {
      clearTimeout(this.pauseTimeoutId);
      this.pauseTimeoutId = null;
    }
  }

  togglePlay(): void {
    if (!this.elements) return;
    // "Paused" includes the ~90ms while a pause's fade-out is still running — the
    // element itself hasn't stopped yet, but the user's intent already has.
    const logicallyPaused = this.elements[this.activeIndex].paused || this.pauseTimeoutId !== null;
    if (logicallyPaused) {
      // Previously `void this.play()` — a rejection here (e.g. the element's src
      // wasn't actually valid/ready yet) vanished as a silent unhandled promise
      // rejection: no toast, no state change, the play button just did nothing
      // with zero explanation. Routing it through the same error state the
      // loadTrack/crossfadeTo failure path already uses gets it the same
      // "Gagal memutar lagu ini." toast + retry button instead.
      this.play().catch(() => {
        this.updateSnapshot({ status: 'error', error: msg('Gagal memutar lagu ini.') });
      });
    } else {
      this.pause();
    }
  }

  seek(timeSec: number): void {
    if (!this.elements) return;
    const element = this.elements[this.activeIndex];
    const duration = element.duration || this.snapshot.duration || 0;
    element.currentTime = Math.min(Math.max(timeSec, 0), duration || timeSec);
  }

  setVolume(volume: number): void {
    this.volume = Math.min(Math.max(volume, 0), 1);
    if (this.context && this.gains) {
      const gain = this.gains[this.activeIndex];
      if (gain) setGainImmediate(gain, this.context, this.volume);
    } else if (this.elements) {
      this.elements[this.activeIndex].volume = this.volume;
    }
  }

  getVolume(): number {
    return this.volume;
  }

  /**
   * Podcast speed (1x to 2x; songs always 1x). Set on both elements, and as defaultPlaybackRate too: element.load(),
   * which every change of track runs, resets playbackRate to that. Works on every platform: on desktop the Web Audio
   * graph follows its element's rate, on iOS/Android it is the element itself. Pitch is kept (preservesPitch).
   */
  setPlaybackRate(rate: number): void {
    this.playbackRate = Math.min(Math.max(rate, 0.5), 3);
    this.applyPlaybackRate();
  }

  getPlaybackRate(): number {
    return this.playbackRate;
  }

  private applyPlaybackRate(): void {
    for (const element of this.elements ?? []) {
      element.preservesPitch = true;
      element.defaultPlaybackRate = this.playbackRate;
      if (element.playbackRate !== this.playbackRate) element.playbackRate = this.playbackRate;
    }
  }

  getCurrentTime(): number {
    return this.elements ? this.elements[this.activeIndex].currentTime : 0;
  }

  getDuration(): number {
    // Deliberately just the trusted metadata value (song.duration, preferred over the
    // browser's own estimate — see loadTrack), no self-correction against currentTime.
    // A previous version of this method extended duration to Math.max(duration,
    // currentTime) to avoid ever showing "current > total" — reasonable-looking, but it
    // masked the real signal that something was wrong instead of fixing it: confirmed via
    // a debug overlay on a real affected device that iOS WebKit can badly miscalculate a
    // progressively-streamed MP4/M4A file's own duration (one measured case was exactly
    // 2x the track's real length) — extending duration to match currentTime just let the
    // seek bar climb right alongside that bad estimate instead of ever flagging a
    // problem. usePlaybackController now compares currentTime directly against the
    // song's real published duration to decide when a track is done — see there.
    return this.snapshot.duration;
  }

  getCurrentSong(): Song | null {
    return this.currentSong;
  }

  /**
   * True when the Web Audio graph isn't actually producing sound (context not
   * 'running') even though we believe playback is active — the <audio> element's own
   * currentTime keeps advancing regardless of whether the GainNode chain downstream
   * is actually connected to real output, so "sound genuinely stopped, but the seek
   * bar keeps ticking" is exactly this state, not a stalled/frozen element. Normally
   * self-heals via bindLifecycleRecovery's resume() calls, but iOS Safari has a
   * documented, currently-unfixed WebKit bug where the context can get permanently
   * stuck 'interrupted' and resume() silently does nothing
   * (bugs.webkit.org/show_bug.cgi?id=263627) — this lets callers detect that dead-end
   * instead of waiting on a recovery that will never come.
   */
  isAudioSilentWhilePlaying(): boolean {
    return this.snapshot.status === 'playing' && this.context !== null && this.context.state !== 'running';
  }

  /**
   * iOS only, a song not on this device yet: its HLS playlist (routes/audio.ts hls.m3u8 ?song=1), which Safari starts
   * after the first ~10 s segment. The whole-file fetch below (networkBlobFor) was the way until 2026-11, but from
   * Indonesia to the VM in Oregon a 3-4 MB file took ~4-5.5 s for a new song (Android, streaming: ~2 s), and Safari
   * still walks a whole fragmented MP4 before playing it, ~2 s even when stored on the phone. Podcasts already play
   * this way on Safari.
   *
   * The playlist is fetched here first so a failure (no segment index in the file, a server error) falls back to the
   * whole-file fetch, exactly as before, instead of failing the song; Safari then reads it from its HTTP cache. Null
   * off iOS: Android and desktop never come through here.
   */
  private async iosSongStartUrl(songId: string, dataSaver: boolean, requestId: number): Promise<string | null> {
    if (!isIOS) return null;
    const hls = songHlsUrl(songId, dataSaver);
    this.updateSnapshot({ status: 'loading', error: null });
    const controller = new AbortController();
    this.blobFetch = controller;
    const timer = setTimeout(() => controller.abort(), HLS_PLAYLIST_TIMEOUT_MS);
    try {
      const response = await fetch(hls, { signal: controller.signal });
      if (response.ok) {
        await response.text();
        return hls;
      }
    } catch {
      // Network trouble or the timeout: the whole-file fetch below gets its own try.
    } finally {
      clearTimeout(timer);
      if (this.blobFetch === controller) this.blobFetch = null;
    }
    // A newer tap (or a stop) took over meanwhile: nothing to fall back to, the caller drops this load.
    if (requestId !== this.playRequestId) return null;
    return this.networkBlobFor(songId, dataSaver);
  }

  /**
   * iOS only. WebKit loads a range-served file as a chain of ~7 serial, mutually cancelling Range requests (measured:
   * 2-4s even with the backend warm, 10s+ on a phone's round trips, and it stalls when a background preload shares the
   * connection). One plain fetch of the whole file and playing it as a blob took ~0.8s in the same test. Returns null —
   * and the caller uses the normal URL — on anything unexpected, or when this device has shown blob audio to be flaky
   * (settingsStore.localAudioEnabled). The bytes are kept in AudioCache so the same song is instant next time.
   */
  private async networkBlobFor(songId: string, dataSaver: boolean): Promise<string | null> {
    if (!isIOS || !useSettingsStore.getState().localAudioEnabled) return null;
    // The fetch can take a couple of seconds and the old track is still sounding meanwhile: say "loading" now, so the
    // spinner shows and nothing treats the old track's position as the new song's.
    this.updateSnapshot({ status: 'loading', error: null });
    const controller = new AbortController();
    this.blobFetch = controller;
    const timer = setTimeout(() => controller.abort(), BLOB_START_TIMEOUT_MS);
    try {
      const response = await fetch(resolveAudioUrl(songId, dataSaver), { signal: controller.signal });
      if (!response.ok) return null;
      const blob = await response.blob();
      if (controller.signal.aborted) return null;
      void AudioCache.store(songId, dataSaver, blob);
      return URL.createObjectURL(blob);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (this.blobFetch === controller) this.blobFetch = null;
    }
  }

  /** A tap must not compete with a background preload of some other song for the same connection. */
  private dropStalePreload(song: Song): void {
    if (!this.elements || !this.preloaded || this.preloaded.songId === song.id) return;
    const spare = this.elements[this.activeIndex === 0 ? 1 : 0];
    const oldSrc = spare.src;
    spare.removeAttribute('src');
    spare.load();
    if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
    this.preloaded = null;
    this.preloadedUrl = null;
  }

  /**
   * play() on an element that already finished loading, retried once. It can be refused or interrupted right at that
   * point (another load() landing on the element, iOS letting the tap's activation lapse during a slow load) — before
   * this the rejection escaped and the song sat ready but paused until the user tapped play again.
   */
  private async playWhenReady(element: HTMLAudioElement, requestId: number): Promise<void> {
    try {
      await element.play();
    } catch {
      if (requestId !== this.playRequestId) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (requestId !== this.playRequestId) return;
      await element.play();
    }
  }

  /** True while a track change owns the spare <audio> element (a method rather than an
   * inline check so it is re-read fresh after an await, not narrowed by an earlier one). */
  private spareElementBusy(): boolean {
    return this.snapshot.status === 'loading' || this.transitionsInFlight > 0;
  }

  private hasUsablePreload(song: Song, dataSaver: boolean, element: HTMLAudioElement): boolean {
    const preloaded = this.preloaded;
    return preloaded !== null && preloaded.songId === song.id && preloaded.dataSaver === dataSaver && element.src !== '' && !element.error;
  }

  /**
   * Waits for `element` (whose src is already set) to become playable, retrying once against `networkUrl` if
   * it was a local blob: URL that failed — iOS Safari has a documented history of unreliable blob: audio (see
   * AudioCache's own note), and this is what lets a device actually hitting that recover silently instead of
   * surfacing "Gagal memutar lagu ini." over something this fixable. recordLocalAudioFailure/Success is what
   * lets the app notice a real pattern (not a one-off) and stop trying blobs at all on a device where they
   * keep failing — see settingsStore.localAudioEnabled.
   */
  private async waitWithBlobFallback(element: HTMLAudioElement, networkUrl: string, requestId: number): Promise<void> {
    const isBlob = element.src.startsWith('blob:');
    // An iOS song's HLS playlist (iosSongStartUrl) that loaded but won't play: the plain file, as before HLS.
    const isSongHls = isIOS && element.src.includes('/hls.m3u8') && element.src.includes('song=1') && networkUrl !== element.src;
    try {
      await waitForEvent(element, 'canplay', CANPLAY_TIMEOUT_MS);
      if (isBlob) useSettingsStore.getState().recordLocalAudioSuccess();
    } catch (error) {
      if (!isBlob && !isSongHls) throw error;
      if (isBlob) {
        useSettingsStore.getState().recordLocalAudioFailure();
        URL.revokeObjectURL(element.src);
      }
      if (requestId !== this.playRequestId) throw error; // a newer request has since claimed this element
      element.src = networkUrl;
      element.load();
      await waitForEvent(element, 'canplay', CANPLAY_TIMEOUT_MS);
    }
  }

  /** Same as waitWithBlobFallback, but also does the initial `element.src = url; element.load()` — for the
   * (more common) case where the caller hasn't pointed the element at `url` yet. */
  private async loadElementWithFallback(element: HTMLAudioElement, url: string, networkUrl: string, requestId: number, autoplay = false): Promise<void> {
    element.src = url;
    element.load();
    const stopStarting = autoplay ? startWhileHidden(element, () => requestId === this.playRequestId) : () => {};
    try {
      await this.waitWithBlobFallback(element, networkUrl, requestId);
    } finally {
      stopStarting();
    }
  }

  private cancelPendingCrossfade(): void {
    if (this.crossfadeTimeoutId !== null) {
      clearTimeout(this.crossfadeTimeoutId);
      this.crossfadeTimeoutId = null;
    }
  }

  /**
   * Cancels any pending or in-flight track transition (loadTrack / crossfadeTo).
   * Increments playRequestId so in-flight async loads bail out before calling play(),
   * aborts in-flight network fetches, and silences/resets the inactive incoming element.
   */
  cancelPendingTransition(): void {
    this.playRequestId += 1;
    this.blobFetch?.abort();
    this.cancelPendingPause();
    this.cancelPendingCrossfade();
    if (this.elements) {
      const inactiveIndex = this.activeIndex === 0 ? 1 : 0;
      const inactiveElement = this.elements[inactiveIndex];
      this.pauseElement(inactiveElement);
      const oldSrc = inactiveElement.src;
      inactiveElement.removeAttribute('src');
      inactiveElement.load();
      if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
      if (this.context && this.gains) {
        const inactiveGain = this.gains[inactiveIndex];
        if (inactiveGain) setGainImmediate(inactiveGain, this.context, 0);
      } else {
        inactiveElement.volume = 0;
      }
    }
  }

  /**
   * Crossfades from the currently active track to `song` over `durationSec`.
   * Falls back to a hard cut (via loadTrack) when durationSec <= 0, or when the
   * browser blocks starting the second element's playback outside a user
   * gesture (observed on iOS Safari) — crossfade is a smoothness nicety, never
   * a requirement for basic playback to keep working.
   */
  async crossfadeTo(song: Song, durationSec: number, options: LoadTrackOptions = {}): Promise<void> {
    this.deferredStart = null;
    this.transitionsInFlight += 1;
    try {
      await this.crossfadeToImpl(song, durationSec, options);
    } catch (error) {
      finishTrace(error instanceof Error && error.message.includes('Timed out') ? 'timeout' : 'error');
      throw error;
    } finally {
      this.transitionsInFlight -= 1;
    }
  }

  private async crossfadeToImpl(song: Song, durationSec: number, options: LoadTrackOptions): Promise<void> {
    this.cancelPendingPause();
    const dataSaver = options.dataSaver ?? false;
    // If Web Audio API is disabled (e.g. iOS fallback), crossfades must degrade to a hard cut.
    if (durationSec <= 0 || !this.context) {
      await this.loadTrack(song, { dataSaver, autoplay: true });
      return;
    }

    const requestId = ++this.playRequestId;
    this.blobFetch?.abort();
    const { context, elements, gains } = this.ensureGraph();
    if (context && context.state === 'suspended') await context.resume();
    if (requestId !== this.playRequestId) return;

    // Without this, the snapshot kept reporting the outgoing track's stale 'playing'
    // status for the entire network+decode wait below — anything reading it externally
    // (the lock-screen media session, the buffering spinner) had no way to tell a skip
    // was even in progress until the new track had already started.
    this.updateSnapshot({ status: 'loading', error: null });

    const outgoingIndex = this.activeIndex;
    const incomingIndex: 0 | 1 = outgoingIndex === 0 ? 1 : 0;
    const outgoingGain = gains[outgoingIndex];
    const incomingElement = elements[incomingIndex];
    const incomingGain = gains[incomingIndex];

    const usePreload = this.hasUsablePreload(song, dataSaver, incomingElement);
    const networkUrl = resolveAudioUrl(song.id, dataSaver);
    if (isIOS) incomingElement.muted = false; // muted while it only held the next track (preloadNextTrack)
    if (usePreload) {
      // Already preloaded natively by preloadNextTrack!
      beginTrace(song, dataSaver ? 'low' : 'high', incomingElement, true);
      this.preloadedUrl = null;
      this.preloaded = null;
    } else {
      const url = (await localUrlFor(song.id, dataSaver)) ?? networkUrl;
      if (requestId !== this.playRequestId) {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        return; // a newer request took over while the cache lookup ran
      }
      this.preloadedUrl = null;
      this.preloaded = null;
      beginTrace(song, dataSaver ? 'low' : 'high', incomingElement, false);
      const oldSrc = incomingElement.src;
      incomingElement.src = url;
      incomingElement.load();
      if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
    }
    if (incomingGain && context) {
      setGainImmediate(incomingGain, context, 0);
    } else {
      incomingElement.volume = 0;
    }

    try {
      await this.waitWithBlobFallback(incomingElement, networkUrl, requestId);
      if (requestId !== this.playRequestId) return; // a newer request has since claimed this same element
      await incomingElement.play();
      if (requestId !== this.playRequestId) {
        // Superseded the instant play() resolved — undo before it's audible, and
        // don't touch activeIndex/gain/fade scheduling, all of which the winning
        // request now owns.
        this.pauseElement(incomingElement);
        return;
      }
    } catch {
      if (requestId !== this.playRequestId) return;
      // Second element could not start (e.g. iOS blocking non-gesture play()) — degrade to a hard cut.
      // Must explicitly silence and stop the OUTGOING element here: the success path
      // below stops it via scheduleFadeOut + the crossfadeTimeoutId cleanup, but this
      // branch returns before ever reaching either — without this, the old track kept
      // playing at full volume underneath whatever loadTrack() below starts next, the
      // exact "dua lagu kedengeran bareng pas skip" overlap bug.
      if (outgoingGain && context) setGainImmediate(outgoingGain, context, 0);
      this.pauseElement(elements[outgoingIndex]);
      this.activeIndex = incomingIndex;
      this.currentSong = song;
      await this.loadTrack(song, { dataSaver, autoplay: true, fadeInSec: 0.3 });
      return;
    }

    this.activeIndex = incomingIndex;
    this.currentSong = song;
    this.updateSnapshot({ status: 'playing', duration: song.duration || incomingElement.duration, error: null });

    if (outgoingGain && context) scheduleFadeOut(outgoingGain, context, durationSec);
    if (incomingGain && context) {
      scheduleFadeIn(incomingGain, context, this.volume, durationSec);
    } else {
      incomingElement.volume = this.volume;
    }

    this.cancelPendingCrossfade();
    this.crossfadeTimeoutId = setTimeout(() => {
      const outgoingElement = elements[outgoingIndex];
      // Only clear if the element hasn't been repurposed for a new preload
      if (!this.preloadedUrl || !outgoingElement.src.endsWith(this.preloadedUrl)) {
        const oldSrc = outgoingElement.src;
        this.pauseElement(outgoingElement);
        outgoingElement.removeAttribute('src');
        outgoingElement.load();
        if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
      }
      this.crossfadeTimeoutId = null;
    }, durationSec * 1000 + 100);
  }

  /**
   * Preloads the next track into the inactive Web Audio element.
   * This forces the mobile browser (iOS Safari / Android Chrome) to natively buffer 
   * the media stream in the background using the OS's prioritized media downloader, 
   * bypassing the JS `fetch()` background throttling that usually starves mobile PWAs.
   */
  async preloadNextTrack(song: Song, dataSaver = false): Promise<void> {
    if (!this.elements) return;
    // Do NOT preload into the inactive element if we are currently in the middle of
    // loading a real track transition (crossfadeTo/loadTrack) — the inactive element
    // is actively being used by that transition, and touching it here would overwrite
    // the song the user just clicked with the one *after* it!
    if (this.spareElementBusy()) return;

    const inactiveIndex = this.activeIndex === 0 ? 1 : 0;
    const inactiveElement = this.elements[inactiveIndex];
    if (this.hasUsablePreload(song, dataSaver, inactiveElement)) return; // already sitting in the spare element

    let url = await localUrlFor(song.id, dataSaver);
    if (!url) url = resolveAudioUrl(song.id, dataSaver);
    const preloadUrl = url.startsWith('blob:') ? url : url + (url.includes('?') ? '&' : '?') + 'priority=low';

    // The cache lookup above is async — a track change may have started while it ran,
    // and that change now owns the spare element.
    if (this.spareElementBusy() || this.activeIndex !== (inactiveIndex === 0 ? 1 : 0)) {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      return;
    }

    // Set the src and force a load. The element is already user-activated (see unlock()),
    // so the browser will honor this background load.
    this.preloadedUrl = preloadUrl;
    this.preloaded = { songId: song.id, dataSaver };
    const oldSrc = inactiveElement.src;
    // iOS picks the lock screen's element among every unmuted one holding a song (HTMLMediaElement's
    // strongestCandidateSession; being the one playing doesn't count), so a paused next track could win it: the card
    // then showed ▶ over music that was playing, and the first tap only "un-paused" the wrong element. Muted, WebKit
    // never considers it (canShowControlsManager); every path that plays it unmutes it first.
    if (isIOS) inactiveElement.muted = true;
    inactiveElement.src = preloadUrl;
    inactiveElement.load();
    if (oldSrc.startsWith('blob:')) URL.revokeObjectURL(oldSrc);
  }

  subscribe(listener: AudioEngineListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): PlaybackState {
    return this.snapshot;
  }
}

export const audioEngine = AudioEngine.getInstance();
