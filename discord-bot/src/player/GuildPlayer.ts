import { EventEmitter } from 'node:events';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  VoiceConnectionStatus,
  createAudioPlayer,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice';
import type { Guild, VoiceBasedChannel } from 'discord.js';
import type { SuwwaraClient } from '../suwwara/client';
import { log } from '../log';
import { MAX_QUEUE_TRACKS, type Track } from '../types';
import { clampBitrateKbps, openAudioPipe, type AudioPipe } from './audioPipe';
import { Autoplay, type PlayHistory } from './autoplay';

const READY_TIMEOUT_MS = 20_000;
const RECONNECT_WINDOW_MS = 5_000;
const WATCH_INTERVAL_MS = 30_000;
const EMPTY_CHANNEL_LEAVE_MS = 3 * 60 * 1000;
// Same wait as an empty channel: three minutes of silence after the queue ran out and the bot goes.
const IDLE_LEAVE_MS = 3 * 60 * 1000;
/** Network-type failures in a row before the player stops trying, so a dead network does not burn the whole queue. */
const MAX_CONSECUTIVE_FAILURES = 3;

/** `empty`: nobody left in the voice channel; `idle`: the queue ran out and nothing played since. */
export type DestroyReason = 'stopped' | 'empty' | 'idle' | 'disconnected' | 'error';

export interface GuildPlayerDeps {
  suwwara: SuwwaraClient;
  maxTrackSec: number;
  history: PlayHistory;
}

/**
 * One guild's voice session: a VoiceConnection, one AudioPlayer, the queue, and at most one ffmpeg at a time.
 * Events: 'trackStart'(track, fresh), 'trackError'(track, message), 'idle'(), 'destroyed'(reason).
 * `fresh`: someone started this song (a play from silence, /ganti), not the queue moving on by itself or a skip.
 */
export class GuildPlayer extends EventEmitter {
  readonly guildId: string;
  readonly startedAt = Date.now();

  private readonly guild: Guild;
  private channelId: string;
  private readonly connection: VoiceConnection;
  private readonly audio: AudioPlayer;
  private readonly autoplay: Autoplay;
  private readonly watch: NodeJS.Timeout;
  private readonly warmAbort = new AbortController();

  private upcoming: Track[] = [];
  private playing: Track | null = null;
  private pipe: AudioPipe | null = null;
  private announced = false;
  // Set by the paths where a person starts playback, cleared once a song actually starts: a fresh song that fails to
  // load hands the flag to the one after it, so the channel still hears that someone pressed play.
  private freshStart = false;
  private failures = 0;
  private bebasOn = false;
  private warmedFor: string | null = null;
  private emptySince: number | null = null;
  private idleSince: number | null = Date.now();
  private destroyed = false;

  constructor(channel: VoiceBasedChannel, private readonly deps: GuildPlayerDeps) {
    super();
    this.guildId = channel.guild.id;
    this.guild = channel.guild;
    this.channelId = channel.id;
    this.autoplay = new Autoplay(deps.suwwara, deps.history, deps.maxTrackSec);

    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    // Standard @discordjs/voice reconnect: a Disconnected that moves on to Signalling/Connecting within 5s is a
    // channel move or a voice server change, anything else means we were kicked or the network is gone.
    this.connection.on(VoiceConnectionStatus.Disconnected, () => {
      Promise.race([
        entersState(this.connection, VoiceConnectionStatus.Signalling, RECONNECT_WINDOW_MS),
        entersState(this.connection, VoiceConnectionStatus.Connecting, RECONNECT_WINDOW_MS),
      ]).catch(() => this.destroy('disconnected'));
    });
    this.connection.on(VoiceConnectionStatus.Destroyed, () => this.destroy('disconnected'));
    this.connection.on('error', (error) => log.warn('player', `voice ${this.guildId}`, error));

    // Pause (the default) when nobody is subscribed keeps the song position if the connection blips.
    this.audio = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.audio.on('error', (error) => log.warn('player', `audio ${this.guildId}`, error));
    this.audio.on('stateChange', (oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Playing && !this.announced && this.playing) {
        this.announced = true;
        this.failures = 0;
        const fresh = this.freshStart;
        this.freshStart = false;
        this.emit('trackStart', this.playing, fresh);
        this.afterTrackStart();
      }
      if (newState.status === AudioPlayerStatus.Idle && oldState.status !== AudioPlayerStatus.Idle) this.onTrackEnd();
    });
    this.connection.subscribe(this.audio);

    this.watch = setInterval(() => this.checkAlone(), WATCH_INTERVAL_MS);
    this.watch.unref();
  }

  /** Resolves once the voice connection is Ready (20s at most); the manager destroys the player when this throws. */
  async ready(): Promise<void> {
    await entersState(this.connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
  }

  /** Moves the bot to another voice channel of the same guild, keeping the queue and the current song. */
  moveTo(channel: VoiceBasedChannel): void {
    if (channel.id === this.channelId) return;
    this.channelId = channel.id;
    this.connection.rejoin({ channelId: channel.id, selfDeaf: true, selfMute: false });
  }

  get voiceChannelId(): string {
    return this.channelId;
  }
  get current(): Track | null {
    return this.playing;
  }
  get queue(): readonly Track[] {
    return this.upcoming;
  }
  get paused(): boolean {
    return this.audio.state.status === AudioPlayerStatus.Paused;
  }
  /** Sending voice packets right now: not paused, not loading, not between songs. */
  get audible(): boolean {
    return this.audio.state.status === AudioPlayerStatus.Playing;
  }
  get bebas(): boolean {
    return this.bebasOn;
  }
  /** Read live: an admin can change the channel's bitrate mid-session; the next song picks it up. */
  get bitrateKbps(): number {
    return clampBitrateKbps(this.channel()?.bitrate);
  }
  /** The human seed /bebas is currently following, for the queue card's footer. */
  get bebasSeed(): Track | null {
    return this.autoplay.seed();
  }

  enqueue(tracks: Track[], opts: { playNext?: boolean } = {}): number {
    if (this.destroyed) return 0;
    const room = Math.max(0, MAX_QUEUE_TRACKS - this.upcoming.length);
    const added = tracks.slice(0, room);
    if (added.length === 0) return 0;
    if (opts.playNext) this.upcoming.unshift(...added);
    else this.upcoming.push(...added);
    for (const track of added) this.autoplay.noteHuman(track);
    if (!this.playing) {
      this.freshStart = true;
      this.playNext();
    }
    else this.warmNext();
    return added.length;
  }

  playNow(track: Track): void {
    if (this.destroyed) return;
    this.upcoming.unshift(track);
    if (this.upcoming.length > MAX_QUEUE_TRACKS) this.upcoming.length = MAX_QUEUE_TRACKS;
    this.autoplay.noteHuman(track);
    this.freshStart = true;
    if (this.playing) this.skip();
    else this.playNext();
  }

  skip(): void {
    if (this.destroyed) return;
    if (this.playing) {
      // Idle → onTrackEnd → next song. stop(true) also works while the song is still Buffering.
      if (!this.audio.stop(true)) this.onTrackEnd();
    } else {
      this.playNext();
    }
  }

  stop(): void {
    this.destroy('stopped');
  }

  togglePause(): boolean {
    if (this.audio.state.status === AudioPlayerStatus.Paused) {
      this.audio.unpause();
      return false;
    }
    return this.audio.pause(true);
  }

  setBebas(on: boolean): void {
    this.bebasOn = on;
    if (on) void this.maybeRefill();
  }

  /** Takes a playlist/album back out: its queued songs, and the current one when it came from that batch. */
  removeBatch(batchId: string): number {
    const before = this.upcoming.length;
    this.upcoming = this.upcoming.filter((t) => t.batchId !== batchId);
    let removed = before - this.upcoming.length;
    if (this.playing?.batchId === batchId) {
      removed += 1;
      this.skip();
    }
    return removed;
  }

  positionSec(): number {
    if (!this.pipe || !this.announced) return 0;
    return this.pipe.resource.playbackDuration / 1000;
  }

  /** Non-bot members in the voice channel. Overloaded because EventEmitter already has listeners(eventName). */
  override listeners(): number;
  override listeners(eventName: string | symbol): Function[];
  override listeners(eventName?: string | symbol): number | Function[] {
    if (eventName !== undefined) return super.listeners(eventName);
    return this.channel()?.members.filter((m) => !m.user.bot).size ?? 0;
  }

  /** Internal: the manager uses this; others call stop(). */
  destroy(reason: DestroyReason): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.watch);
    this.warmAbort.abort();
    this.upcoming = [];
    this.killPipe();
    this.playing = null;
    this.audio.removeAllListeners('stateChange');
    this.audio.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    log.info('player', `${this.guildId} selesai (${reason})`);
    this.emit('destroyed', reason);
  }

  private channel(): VoiceBasedChannel | null {
    const channel = this.guild.channels.cache.get(this.channelId);
    return channel?.isVoiceBased() ? channel : null;
  }

  private killPipe(): void {
    this.pipe?.kill();
    this.pipe = null;
  }

  private playNext(): void {
    if (this.destroyed) return;
    this.killPipe();
    const track = this.upcoming.shift() ?? null;
    this.playing = track;
    this.announced = false;
    if (!track) {
      this.idleSince = Date.now();
      this.emit('idle');
      void this.maybeRefill();
      return;
    }
    this.idleSince = null;
    if (track.durationSec > this.deps.maxTrackSec) {
      const minutes = Math.round(this.deps.maxTrackSec / 60);
      this.onFailure(track, `Lagu ini lebih dari ${minutes} menit, dilewati.`, false);
      return;
    }
    this.pipe = openAudioPipe(this.deps.suwwara, track, this.bitrateKbps);
    this.audio.play(this.pipe.resource);
  }

  private onTrackEnd(): void {
    if (this.destroyed) return;
    const track = this.playing;
    const pipe = this.pipe;
    this.killPipe();
    if (track && pipe?.failure) {
      this.onFailure(track, pipe.failure, !pipe.refused);
      return;
    }
    this.playNext();
  }

  /** `counts` = a failure that hints at the network/backend being down (not a refusal or a too-long song). */
  private onFailure(track: Track, message: string, counts: boolean): void {
    this.emit('trackError', track, message);
    if (counts) this.failures += 1;
    if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.failures = 0;
      this.playing = null;
      this.announced = false;
      this.idleSince = Date.now();
      this.emit('trackError', track, 'Tiga lagu berturut-turut gagal dimuat. Pemutaran dihentikan dulu, coba lagi sebentar lagi.');
      this.emit('idle');
      return;
    }
    this.playNext();
  }

  private afterTrackStart(): void {
    if (this.playing) this.deps.history.markPlayed(this.playing);
    this.warmNext();
    void this.maybeRefill();
  }

  /** Pre-resolves the next song once, in the backend's LOW lane, so it starts without waiting behind anyone. */
  private warmNext(): void {
    const next = this.upcoming[0];
    if (!next || !this.playing || this.warmedFor === next.videoId) return;
    this.warmedFor = next.videoId;
    this.deps.suwwara.warm(next.videoId, this.warmAbort.signal).catch(() => {});
  }

  private async maybeRefill(): Promise<void> {
    if (!this.bebasOn || this.destroyed) return;
    const picks = await this.autoplay.refill({ queued: this.upcoming, current: this.playing });
    if (this.destroyed || !this.bebasOn || picks.length === 0) return;
    const seen = new Set(this.upcoming.map((t) => t.videoId));
    const fresh = picks.filter((t) => !seen.has(t.videoId)).slice(0, Math.max(0, MAX_QUEUE_TRACKS - this.upcoming.length));
    this.upcoming.push(...fresh);
    if (!this.playing) {
      // From silence (/bebas just switched on, or a retry while idle): that is a start, not the queue moving on.
      this.freshStart = true;
      this.playNext();
    }
    else this.warmNext();
  }

  private checkAlone(): void {
    if (this.destroyed) return;
    const now = Date.now();
    if (this.listeners() === 0) {
      this.emptySince ??= now;
      if (now - this.emptySince >= EMPTY_CHANNEL_LEAVE_MS) return this.destroy('empty');
    } else {
      this.emptySince = null;
    }
    // Nothing playing: an empty queue, or stopped after three failures in a row. Either way 3 minutes is enough.
    if (!this.playing) {
      this.idleSince ??= now;
      // With /bebas on an idle player means autoplay found nothing; try again, but still leave after the same wait.
      if (this.bebasOn) void this.maybeRefill();
      if (now - this.idleSince >= IDLE_LEAVE_MS) return this.destroy('idle');
    }
  }
}
