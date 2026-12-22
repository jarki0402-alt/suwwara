import { EventEmitter } from 'node:events';
import type { VoiceBasedChannel } from 'discord.js';
import type { SuwwaraClient } from '../suwwara/client';
import { GuildPlayer, type DestroyReason } from './GuildPlayer';
import { PlayHistory } from './autoplay';
import { StallWatch } from './stallWatch';

export class PlayerLimitError extends Error {}

/** Guilds whose 3-hour play history outlives their player (stop then /mulai again must not replay the same picks). */
const MAX_HISTORIES = 50;

/**
 * Owns every guild's player. maxActiveGuilds caps simultaneous ffmpeg encoders: each one is ~20-30MB and a share of
 * the single vCPU the whole VM lives on.
 * Events: 'destroyed'(guildId, reason).
 */
export class PlayerManager extends EventEmitter {
  private readonly players = new Map<string, GuildPlayer>();
  private readonly histories = new Map<string, PlayHistory>();
  private readonly stalls = new StallWatch(() => this.active().some((player) => player.audible));

  constructor(private readonly deps: { suwwara: SuwwaraClient; maxActiveGuilds: number; maxTrackSec: number }) {
    super();
  }

  get(guildId: string): GuildPlayer | undefined {
    return this.players.get(guildId);
  }

  /** Join (or move to) this voice channel; throws PlayerLimitError when maxActiveGuilds players already exist. */
  async join(channel: VoiceBasedChannel): Promise<GuildPlayer> {
    const guildId = channel.guild.id;
    const existing = this.players.get(guildId);
    if (existing) {
      existing.moveTo(channel);
      return existing;
    }
    if (this.players.size >= this.deps.maxActiveGuilds) {
      throw new PlayerLimitError('Bot sedang memutar di terlalu banyak server. Coba lagi nanti.');
    }
    const player = new GuildPlayer(channel, { suwwara: this.deps.suwwara, maxTrackSec: this.deps.maxTrackSec, history: this.history(guildId) });
    // Registered before the await so two /mulai at once share one player instead of both joining.
    this.players.set(guildId, player);
    this.stalls.start();
    player.once('destroyed', (reason: DestroyReason) => {
      if (this.players.get(guildId) === player) this.players.delete(guildId);
      if (this.players.size === 0) this.stalls.stop();
      this.emit('destroyed', guildId, reason);
    });
    try {
      await player.ready();
    } catch (error) {
      player.destroy('error');
      throw error;
    }
    return player;
  }

  destroy(guildId: string): void {
    this.players.get(guildId)?.stop();
  }

  active(): GuildPlayer[] {
    return [...this.players.values()];
  }

  /** Graceful shutdown: kills every ffmpeg and leaves every voice channel. */
  destroyAll(): void {
    for (const player of [...this.players.values()]) player.stop();
  }

  private history(guildId: string): PlayHistory {
    let history = this.histories.get(guildId);
    if (history) {
      this.histories.delete(guildId); // LRU: re-insert as newest
    } else {
      history = new PlayHistory();
    }
    this.histories.set(guildId, history);
    while (this.histories.size > MAX_HISTORIES) {
      const oldest = this.histories.keys().next().value;
      if (oldest === undefined) break;
      this.histories.delete(oldest);
    }
    return history;
  }
}
