import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
  type Interaction,
  type Message,
  type MessageActionRowComponentBuilder,
  type StringSelectMenuInteraction,
  type VoiceBasedChannel,
} from 'discord.js';
import type { Config } from '../config';
import { log } from '../log';
import type { DestroyReason, GuildPlayer } from '../player/GuildPlayer';
import { PlayerLimitError, PlayerManager } from '../player/manager';
import { RateLimiter } from '../security/rateLimit';
import { LIMIT, longDuration, safeLine } from '../security/text';
import { resolveInput } from '../sources';
import type { GuildStore } from '../store/guildStore';
import type { SuwwaraClient } from '../suwwara/client';
import type { CollectionInfo, SkippedTrack, Track, TrackInfo } from '../types';
import {
  addedCard,
  button,
  COLOR_BAD,
  COLOR_OK,
  COLOR_PENDING,
  NO_PINGS,
  nowPlayingCard,
  type Payload,
  playlistCard,
  type PlaylistProgress,
  queueCard,
  row,
  SUWWARA_ORANGE,
  text,
} from './cards';
import { COMMANDS } from './commands';
import { LyricsSessions, plainPage } from './lyricsLive';

/**
 * Everything Discord-facing: slash commands, buttons, the drop channel, owner approval and /status. Players and link
 * resolving live elsewhere; this file only decides who may do what and what the chat shows.
 */

const MSG = {
  notApproved: 'Server ini belum disetujui pemilik Suwwara.',
  sameVoice: 'Masuk ke voice channel yang sama dulu.',
  joinVoice: 'Masuk ke voice channel dulu.',
  slowDown: 'Pelan-pelan dulu, coba lagi sebentar lagi.',
  ownerOnly: 'Perintah ini khusus pemilik.',
  nothingPlaying: 'Belum ada lagu yang diputar.',
  busy: 'Bot sedang dipakai di 3 server lain. Coba lagi nanti.',
  otherChannel: 'Bot sedang memutar di voice channel lain di server ini.',
  failed: 'Ada yang salah. Coba lagi sebentar lagi.',
} as const;

const PLAYLIST_EDIT_GAP_MS = 5_000;
// A 100-song playlist matches in well under this; the cap only stops a hung source from holding a resolve forever.
const RESOLVE_TIMEOUT_MS = 5 * 60 * 1000;
const DROP_MAX_CHARS = 300;
/** /status "24 jam" numbers come from here; one entry per song started, so a hard cap keeps it bounded. */
const MAX_RECENT_PLAYS = 5_000;

const LEAVE_NOTICE: Partial<Record<DestroyReason, string>> = {
  empty: 'Suwwara keluar dari voice karena tidak ada yang mendengarkan selama 3 menit. Pakai /mulai untuk memutar lagi.',
  idle: 'Antrean sudah habis, Suwwara keluar dari voice. Pakai /mulai untuk memutar lagi.',
};

/** Either a slash command's deferred reply or a reply to a message in the drop channel, first show sends, later edit. */
interface Responder {
  show(payload: Payload): Promise<void>;
}

interface GuildUi {
  /** Text channel of the last command, where "Sedang diputar" cards go. */
  textChannelId: string | null;
  /** The previous "Sedang diputar" card, so its buttons can be taken away when the next one is posted. */
  lastCard: Message | null;
}

export class SuwwaraBot {
  readonly players: PlayerManager;
  private readonly limiter = new RateLimiter(5, 10_000);
  private readonly lyrics: LyricsSessions;
  private readonly ui = new Map<string, GuildUi>();
  private readonly wired = new WeakSet<GuildPlayer>();
  /** Running playlist resolves by batch id, so "Batalkan playlist" can stop the matching too, not just the queue. */
  private readonly resolving = new Map<string, AbortController>();
  private readonly recentPlays: { at: number; seconds: number }[] = [];
  private readonly bootAt = Date.now();
  private pendingTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly client: Client,
    private readonly config: Config,
    private readonly store: GuildStore,
    private readonly suwwara: SuwwaraClient,
  ) {
    this.players = new PlayerManager({ suwwara, maxActiveGuilds: config.maxActiveGuilds, maxTrackSec: config.maxTrackSec });
    this.lyrics = new LyricsSessions(suwwara);
  }

  attach(): void {
    this.client.once('clientReady', () => {
      void this.onReady().catch((error: unknown) => log.error('bot', 'gagal menyiapkan server', error instanceof Error ? error : undefined));
    });
    this.client.on('guildCreate', (guild) => void this.onGuildCreate(guild).catch((e: unknown) => log.error('bot', 'guildCreate gagal', asError(e))));
    this.client.on('guildDelete', (guild) => {
      this.players.destroy(guild.id);
      this.ui.delete(guild.id);
      this.lyrics.stopGuild(guild.id);
      if (this.store.status(guild.id) === 'pending') this.store.remove(guild.id);
    });
    this.client.on('interactionCreate', (interaction) => void this.onInteraction(interaction));
    if (this.config.dropChannelName) {
      this.client.on('messageCreate', (message) => void this.onMessage(message).catch((e: unknown) => log.warn('drop', 'pesan gagal diproses', asError(e))));
    }
  }

  shutdown(): void {
    if (this.pendingTimer) clearInterval(this.pendingTimer);
    this.limiter.stop();
    for (const c of this.resolving.values()) c.abort();
    this.players.destroyAll();
  }

  // ---- boot and approval ----

  private async onReady(): Promise<void> {
    log.info('bot', `masuk sebagai ${this.client.user?.tag ?? '?'}`);
    const now = Date.now();
    for (const id of this.config.bootstrapGuilds) {
      const guild = this.client.guilds.cache.get(id);
      this.store.approve(id, guild?.name ?? '', now, true);
    }
    for (const guild of this.client.guilds.cache.values()) {
      await this.onGuildCreate(guild, true).catch((e: unknown) => log.warn('bot', `server ${guild.id} gagal disiapkan`, asError(e)));
    }
    this.pendingTimer = setInterval(() => void this.leaveExpiredPending(), 60 * 60 * 1000);
    this.pendingTimer.unref();
    void this.leaveExpiredPending();
  }

  private async onGuildCreate(guild: Guild, atBoot = false): Promise<void> {
    const status = this.store.status(guild.id);
    if (status === 'approved') {
      this.store.approve(guild.id, guild.name);
      await this.registerCommands(guild);
      return;
    }
    if (status === 'rejected') {
      log.info('bot', `keluar dari server yang ditolak ${guild.id}`);
      await guild.leave();
      return;
    }
    if (status === 'pending') {
      // Already asked: a restart must not DM the owner again for the same server.
      if (atBoot) return;
    }
    if (!this.store.canApprove() || !this.store.markPending(guild.id, guild.name)) {
      log.info('bot', `keluar dari ${guild.id}: batas server penuh`);
      await guild.leave();
      return;
    }
    await this.askOwner(guild).catch((e: unknown) => log.warn('bot', 'DM persetujuan gagal', asError(e)));
    await this.greetPending(guild).catch(() => {});
  }

  private async registerCommands(guild: Guild): Promise<void> {
    try {
      await guild.commands.set(COMMANDS);
    } catch (error) {
      log.warn('bot', `daftar perintah gagal di ${guild.id}`, asError(error));
    }
  }

  private async greetPending(guild: Guild): Promise<void> {
    const channel = guild.systemChannel;
    const me = guild.members.me;
    if (!channel || !me || !channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return;
    await channel.send(text('Bot Suwwara menunggu persetujuan pemiliknya.'));
  }

  private approvalEmbed(guild: Guild | null, id: string, name: string, state: 'pending' | 'approved' | 'rejected'): EmbedBuilder {
    const title = state === 'pending' ? 'Server baru menunggu persetujuan' : state === 'approved' ? 'Disetujui' : 'Ditolak';
    const color = state === 'pending' ? COLOR_PENDING : state === 'approved' ? COLOR_OK : COLOR_BAD;
    const embed = new EmbedBuilder().setColor(color).setTitle(title);
    const joinedAt = this.store.get(id)?.joinedAt ?? Date.now();
    embed.addFields(
      { name: 'Nama', value: safeLine(guild?.name ?? name, LIMIT.field) || '-', inline: true },
      { name: 'Anggota', value: guild ? String(guild.memberCount) : '-', inline: true },
      { name: 'Pemilik', value: guild ? `<@${guild.ownerId}>` : '-', inline: true },
      { name: 'Bot masuk', value: `<t:${Math.round(joinedAt / 1000)}:R>`, inline: true },
    );
    const icon = guild?.iconURL({ size: 128 });
    if (icon) embed.setThumbnail(icon);
    embed.setFooter({ text: `ID server ${id}` });
    return embed;
  }

  private async askOwner(guild: Guild): Promise<void> {
    const owner = await this.client.users.fetch(this.config.ownerId);
    await owner.send({
      embeds: [this.approvalEmbed(guild, guild.id, guild.name, 'pending')],
      components: [row(button(`ap:yes:${guild.id}`, 'Setujui', ButtonStyle.Success), button(`ap:no:${guild.id}`, 'Tolak', ButtonStyle.Danger))],
      allowedMentions: NO_PINGS,
    });
  }

  private async leaveExpiredPending(): Promise<void> {
    for (const record of this.store.expiredPending()) {
      log.info('bot', `server ${record.id} tidak disetujui 24 jam, keluar`);
      this.store.remove(record.id);
      await this.client.guilds.cache
        .get(record.id)
        ?.leave()
        .catch(() => {});
    }
  }

  private async onApproval(interaction: ButtonInteraction, approve: boolean, guildId: string): Promise<void> {
    const guild = this.client.guilds.cache.get(guildId) ?? null;
    const name = guild?.name ?? this.store.get(guildId)?.name ?? '';
    if (approve) {
      if (!guild) {
        this.store.remove(guildId);
        await interaction.update({ embeds: [this.approvalEmbed(null, guildId, name, 'rejected').setTitle('Bot sudah tidak ada di server itu')], components: [], allowedMentions: NO_PINGS });
        return;
      }
      if (!this.store.approve(guildId, name)) {
        await interaction.reply({ ...text(`Batas ${this.config.maxApprovedGuilds} server disetujui sudah penuh.`), flags: MessageFlags.Ephemeral });
        return;
      }
      await this.registerCommands(guild);
      await interaction.update({ embeds: [this.approvalEmbed(guild, guildId, name, 'approved')], components: [], allowedMentions: NO_PINGS });
      log.info('bot', `server ${guildId} disetujui`);
      const channel = guild.systemChannel;
      const me = guild.members.me;
      if (channel && me && channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        await channel.send(text('Bot Suwwara sudah disetujui. Pakai /mulai untuk memutar lagu.')).catch(() => {});
      }
      return;
    }
    this.store.reject(guildId, name);
    this.players.destroy(guildId);
    await guild?.leave().catch(() => {});
    await interaction.update({ embeds: [this.approvalEmbed(guild, guildId, name, 'rejected')], components: [], allowedMentions: NO_PINGS });
    log.info('bot', `server ${guildId} ditolak`);
  }

  // ---- interactions ----

  private async onInteraction(interaction: Interaction): Promise<void> {
    try {
      if (interaction.user.bot) return;
      if (interaction.isChatInputCommand()) await this.onCommand(interaction);
      else if (interaction.isButton()) await this.onButton(interaction);
      else if (interaction.isStringSelectMenu()) await this.onSelect(interaction);
    } catch (error) {
      log.error('bot', 'interaksi gagal', asError(error));
      if (interaction.isRepliable()) {
        const payload = { ...text(MSG.failed), flags: MessageFlags.Ephemeral } as const;
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
        else await interaction.reply(payload).catch(() => {});
      }
    }
  }

  private ephemeral(interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction, message: string): Promise<unknown> {
    const payload = { ...text(message), flags: MessageFlags.Ephemeral } as const;
    if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
    return interaction.reply(payload);
  }

  private voiceChannelOf(guild: Guild, userId: string): VoiceBasedChannel | null {
    return guild.voiceStates.cache.get(userId)?.channel ?? null;
  }

  /** Controls are for people listening along, not anyone in the server (PRD, Tampilan di chat). */
  private inSameVoice(guild: Guild, userId: string, player: GuildPlayer): boolean {
    return guild.voiceStates.cache.get(userId)?.channelId === player.voiceChannelId;
  }

  private noteChannel(guildId: string, channelId: string | null): void {
    const ui = this.uiFor(guildId);
    if (channelId) ui.textChannelId = channelId;
  }

  private uiFor(guildId: string): GuildUi {
    let ui = this.ui.get(guildId);
    if (!ui) {
      ui = { textChannelId: null, lastCard: null };
      this.ui.set(guildId, ui);
    }
    return ui;
  }

  private async onCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.limiter.hit(interaction.user.id)) {
      await this.ephemeral(interaction, MSG.slowDown);
      return;
    }
    if (interaction.commandName === 'status') {
      if (interaction.user.id !== this.config.ownerId) {
        await this.ephemeral(interaction, MSG.ownerOnly);
        return;
      }
      await interaction.reply({ ...this.statusCard(null), flags: MessageFlags.Ephemeral });
      return;
    }
    const guild = interaction.guild;
    if (!guild) {
      await this.ephemeral(interaction, 'Perintah ini hanya bisa dipakai di server.');
      return;
    }
    if (!this.store.isApproved(guild.id)) {
      await this.ephemeral(interaction, MSG.notApproved);
      return;
    }
    this.noteChannel(guild.id, interaction.channelId);
    const player = this.players.get(guild.id);
    const userId = interaction.user.id;

    switch (interaction.commandName) {
      case 'mulai':
      case 'ganti': {
        const input = interaction.options.getString('lagu')?.trim().slice(0, DROP_MAX_CHARS) ?? '';
        const playNow = interaction.commandName === 'ganti';
        if (playNow && !input) {
          if (!player?.current) return void (await this.ephemeral(interaction, MSG.nothingPlaying));
          if (!this.inSameVoice(guild, userId, player)) return void (await this.ephemeral(interaction, MSG.sameVoice));
          player.skip();
          await interaction.reply(text(`Dilewati oleh <@${userId}>.`));
          return;
        }
        if (!input) return void (await this.ephemeral(interaction, 'Tulis judul atau link lagunya.'));
        const voice = this.voiceChannelOf(guild, userId);
        if (!voice) return void (await this.ephemeral(interaction, MSG.joinVoice));
        if (player && player.voiceChannelId !== voice.id) {
          return void (await this.ephemeral(interaction, playNow ? MSG.sameVoice : MSG.otherChannel));
        }
        await interaction.deferReply();
        const responder: Responder = {
          show: async (payload) => {
            await interaction.editReply(payload);
          },
        };
        await this.play(guild, voice, userId, input, playNow, responder);
        return;
      }
      case 'diem': {
        if (!player) return void (await this.ephemeral(interaction, MSG.nothingPlaying));
        if (!this.inSameVoice(guild, userId, player)) return void (await this.ephemeral(interaction, MSG.sameVoice));
        this.players.destroy(guild.id);
        await interaction.reply(text(`Dihentikan oleh <@${userId}>. Antrean dikosongkan.`));
        return;
      }
      case 'bebas': {
        if (!player) return void (await this.ephemeral(interaction, 'Putar satu lagu dulu dengan /mulai, baru nyalakan mode bebas.'));
        if (!this.inSameVoice(guild, userId, player)) return void (await this.ephemeral(interaction, MSG.sameVoice));
        player.setBebas(!player.bebas);
        await interaction.reply(
          text(player.bebas ? 'Mode bebas nyala: lagu senada ditambahkan otomatis saat antrean hampir habis.' : 'Mode bebas mati.'),
        );
        return;
      }
      case 'antrean': {
        if (!player) return void (await this.ephemeral(interaction, 'Antrean kosong.'));
        await interaction.reply(queueCard(player, 0));
        return;
      }
      case 'lagu': {
        if (!player?.current) return void (await this.ephemeral(interaction, MSG.nothingPlaying));
        await interaction.reply(nowPlayingCard(player));
        return;
      }
      case 'lirik': {
        await this.lyrics.start(interaction, player, () => this.players.get(guild.id) === player);
        return;
      }
      default:
        await this.ephemeral(interaction, 'Perintah tidak dikenal.');
    }
  }

  private async onButton(interaction: ButtonInteraction): Promise<void> {
    const [scope, action, arg, extra] = interaction.customId.split(':');
    if (scope === 'ap' || scope === 'st') {
      if (interaction.user.id !== this.config.ownerId) return void (await this.ephemeral(interaction, MSG.ownerOnly));
      if (scope === 'ap' && arg) return this.onApproval(interaction, action === 'yes', arg);
      if (scope === 'st' && arg) return this.onStatusAction(interaction, action ?? '', arg);
      return;
    }
    if (!this.limiter.hit(interaction.user.id)) return void (await this.ephemeral(interaction, MSG.slowDown));
    const guild = interaction.guild;
    if (!guild) return;
    if (!this.store.isApproved(guild.id)) return void (await this.ephemeral(interaction, MSG.notApproved));
    const player = this.players.get(guild.id);
    const userId = interaction.user.id;

    if (scope === 'ly') {
      if (action === 'close') {
        this.lyrics.stopUser(guild.id, userId);
        await interaction.update(text('Lirik ditutup.'));
        return;
      }
      if (action === 'p' && arg) {
        const payload = await this.suwwara.lyrics(arg).catch(() => null);
        if (!payload || payload.type !== 'plain') return void (await interaction.update(text('Lirik belum tersedia untuk lagu ini.')));
        const title = player?.current?.videoId === arg ? player.current.title : 'Lirik';
        await interaction.update(plainPage(arg, title, payload.text, Number(extra) || 0));
      }
      return;
    }
    if (scope === 'q') {
      if (!player) return void (await interaction.update(text('Antrean kosong.')));
      await interaction.update(queueCard(player, Number(action) || 0));
      return;
    }
    if (scope === 'pl' && action === 'queue') {
      if (!player) return void (await this.ephemeral(interaction, 'Antrean kosong.'));
      await interaction.reply({ ...queueCard(player, 0), flags: MessageFlags.Ephemeral });
      return;
    }
    if (scope === 'np' && action === 'lyrics') {
      await this.lyrics.start(interaction, player, () => this.players.get(guild.id) === player);
      return;
    }

    // Everything below changes playback: same voice channel only.
    if (!player) return void (await this.ephemeral(interaction, MSG.nothingPlaying));
    if (!this.inSameVoice(guild, userId, player)) return void (await this.ephemeral(interaction, MSG.sameVoice));
    this.noteChannel(guild.id, interaction.channelId);

    if (scope === 'pl' && action === 'cancel' && arg) {
      this.resolving.get(arg)?.abort();
      const removed = player.removeBatch(arg);
      await interaction.reply(text(`Playlist dibatalkan oleh <@${userId}>, ${removed} lagu dikeluarkan dari antrean.`));
      return;
    }
    switch (action) {
      case 'pause':
        player.togglePause();
        await interaction.update(nowPlayingCard(player));
        return;
      case 'skip':
        await interaction.deferUpdate();
        player.skip();
        return;
      case 'stop':
        this.players.destroy(guild.id);
        await interaction.reply(text(`Dihentikan oleh <@${userId}>. Antrean dikosongkan.`));
        return;
      case 'bebas':
        player.setBebas(!player.bebas);
        await interaction.update(nowPlayingCard(player));
        return;
      default:
        await this.ephemeral(interaction, 'Tombol ini sudah tidak berlaku.');
    }
  }

  private async onSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    if (interaction.customId !== 'st:sel') return;
    if (interaction.user.id !== this.config.ownerId) return void (await this.ephemeral(interaction, MSG.ownerOnly));
    await interaction.update(this.statusCard(interaction.values[0] ?? null));
  }

  private async onStatusAction(interaction: ButtonInteraction, action: string, guildId: string): Promise<void> {
    const guild = this.client.guilds.cache.get(guildId);
    const name = safeLine(guild?.name ?? this.store.get(guildId)?.name ?? guildId, 100);
    if (action === 'stop') {
      this.players.destroy(guildId);
      await interaction.update({ ...this.statusCard(guildId), content: `Pemutaran di ${name} dihentikan.` });
      return;
    }
    if (action === 'leave') {
      this.players.destroy(guildId);
      this.store.reject(guildId, guild?.name ?? '');
      await guild?.leave().catch(() => {});
      await interaction.update({ ...this.statusCard(null), content: `Bot keluar dari ${name}.` });
      log.info('bot', `pemilik mengeluarkan bot dari ${guildId}`);
    }
  }

  private statusCard(selected: string | null): Payload {
    const now = Date.now();
    const rss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const active = this.players.active();
    const listeners = active.reduce((sum, p) => sum + p.listeners(), 0);
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const recent = this.recentPlays.filter((p) => p.at >= dayAgo);
    const embed = new EmbedBuilder()
      .setColor(SUWWARA_ORANGE)
      .setTitle('Status bot Suwwara')
      .addFields(
        { name: 'Online', value: longDuration((now - this.bootAt) / 1000), inline: true },
        { name: 'RAM', value: `${rss} MB dari 256 MB`, inline: true },
        { name: 'Server', value: `${this.store.count('approved')} disetujui · ${this.store.count('pending')} menunggu`, inline: true },
        { name: 'Memutar', value: `${active.length} dari ${this.config.maxActiveGuilds}`, inline: true },
        { name: 'Pendengar', value: String(listeners), inline: true },
        { name: '24 jam', value: `${recent.length} lagu · ${longDuration(recent.reduce((s, p) => s + p.seconds, 0))}`, inline: true },
      );
    for (const p of active.slice(0, 10)) {
      const guild = this.client.guilds.cache.get(p.guildId);
      const voice = guild?.channels.cache.get(p.voiceChannelId);
      const song = p.current ? `${safeLine(p.current.title, 100)} · ${safeLine(p.current.artist, 60)}` : 'Menunggu lagu';
      embed.addFields({
        name: `${safeLine(guild?.name ?? p.guildId, 100)} · ${safeLine(voice?.name ?? '?', 100)}`.slice(0, LIMIT.fieldName),
        value: `${song}\n${p.listeners()} pendengar · sejak <t:${Math.round(p.startedAt / 1000)}:R> · antrean ${p.queue.length}`.slice(0, LIMIT.field),
      });
    }
    const approved = this.store.list('approved').slice(0, 25);
    const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    if (approved.length > 0) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId('st:sel')
        .setPlaceholder('Pilih server')
        .addOptions(
          approved.map((g) => ({
            label: (this.client.guilds.cache.get(g.id)?.name ?? g.name ?? g.id).slice(0, LIMIT.selectLabel) || g.id,
            value: g.id,
            default: g.id === selected,
          })),
        );
      components.push(new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu));
      const id = selected ?? 'none';
      components.push(
        row(
          button(`st:stop:${id}`, 'Hentikan pemutaran', ButtonStyle.Secondary, !selected || !this.players.get(selected)),
          button(`st:leave:${id}`, 'Keluarkan bot', ButtonStyle.Danger, !selected),
        ),
      );
    }
    return { content: '', embeds: [embed], components, allowedMentions: NO_PINGS };
  }

  // ---- drop channel ----

  private async onMessage(message: Message): Promise<void> {
    if (message.author.bot || message.webhookId || !message.inGuild()) return;
    const channel = message.channel;
    if (!('name' in channel) || channel.name !== this.config.dropChannelName) return;
    const guild = message.guild;
    // Pending/rejected servers: silence, the system channel greeting already said why.
    if (!this.store.isApproved(guild.id)) return;
    const input = message.content.trim().slice(0, DROP_MAX_CHARS);
    if (!input) return;
    const reply = (content: string) => message.reply(text(content)).then(() => undefined);
    if (!this.limiter.hit(message.author.id)) return reply(MSG.slowDown);
    const voice = this.voiceChannelOf(guild, message.author.id);
    if (!voice) return reply(MSG.joinVoice);
    const player = this.players.get(guild.id);
    if (player && player.voiceChannelId !== voice.id) return reply(MSG.otherChannel);
    this.noteChannel(guild.id, message.channelId);
    let sent: Message | null = null;
    const responder: Responder = {
      show: async (payload) => {
        if (sent) await sent.edit(payload);
        else sent = await message.reply(payload);
      },
    };
    // Plain words in #lagu are searched like /mulai: the channel exists for exactly that.
    await this.play(guild, voice, message.author.id, input, false, responder);
  }

  // ---- playing ----

  private async play(guild: Guild, voice: VoiceBasedChannel, userId: string, input: string, playNow: boolean, responder: Responder): Promise<void> {
    let player: GuildPlayer;
    try {
      player = await this.players.join(voice);
    } catch (error) {
      if (error instanceof PlayerLimitError) return responder.show(text(MSG.busy));
      log.warn('bot', `gagal masuk voice di ${guild.id}`, asError(error));
      return responder.show(text('Gagal masuk ke voice channel. Pastikan bot boleh Connect dan Speak di sana.'));
    }
    this.wire(player);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS);
    timeout.unref();
    const alive = () => !controller.signal.aborted && this.players.get(guild.id) === player;

    let progress: PlaylistProgress | null = null;
    let single: { track: TrackInfo; position: number; playingNow: boolean } | null = null;
    let lastEdit = 0;
    let editTimer: NodeJS.Timeout | null = null;
    let first = true;
    let showing: Promise<void> = Promise.resolve();

    // Edits go through one chain so they land in order, and at most one per 5s while matching (Discord rate limits
    // edits per message; the PRD wants the progress line updated rarely).
    const pushCard = (force: boolean) => {
      if (!progress) return;
      const snapshot = progress;
      const due = lastEdit + PLAYLIST_EDIT_GAP_MS - Date.now();
      if (!force && due > 0) {
        if (!editTimer) {
          editTimer = setTimeout(() => {
            editTimer = null;
            pushCard(true);
          }, due);
          editTimer.unref();
        }
        return;
      }
      if (editTimer) {
        clearTimeout(editTimer);
        editTimer = null;
      }
      lastEdit = Date.now();
      showing = showing.then(() => responder.show(playlistCard(snapshot))).catch((e: unknown) => log.warn('bot', 'kartu playlist gagal diedit', asError(e)));
    };

    const toTrack = (info: TrackInfo): Track => ({ ...info, requestedBy: userId, batchId: progress?.batchId ?? null });

    const sink = {
      collection: (info: CollectionInfo) => {
        const batchId = randomUUID();
        progress = { info, batchId, matched: [], skipped: [], done: 0, total: info.totalTracks, finished: false, cancelled: false, overflow: 0 };
        this.resolving.set(batchId, controller);
        pushCard(true);
      },
      track: (info: TrackInfo) => {
        if (!alive()) return;
        const track = toTrack(info);
        const wasIdle = !player.current && player.queue.length === 0;
        let added: number;
        if (playNow && first) {
          player.playNow(track);
          added = 1;
        } else {
          added = player.enqueue([track]);
        }
        first = false;
        if (progress) {
          if (added > 0) progress.matched.push(info);
          else progress.overflow += 1;
          pushCard(false);
        } else if (!single) {
          single = { track: info, position: player.queue.length, playingNow: playNow || wasIdle };
        }
      },
      skipped: (track: SkippedTrack) => {
        // Bounded by MAX_PLAYLIST_TRACKS upstream; the card shows 5 and a count.
        if (!progress) return;
        progress.skipped.push(track);
        pushCard(false);
      },
      progress: (done: number, total: number) => {
        if (!progress) return;
        progress.done = done;
        progress.total = total;
        pushCard(false);
      },
    };

    let outcome;
    try {
      outcome = await resolveInput(input, { suwwara: this.suwwara, maxTrackSec: this.config.maxTrackSec }, sink, controller.signal);
    } catch (error) {
      log.warn('bot', 'resolve gagal', asError(error));
      outcome = { ok: false as const, reason: 'unavailable' as const, message: 'Sumber lagu tidak menjawab. Coba lagi sebentar lagi.' };
    } finally {
      clearTimeout(timeout);
    }
    const finalProgress = progress as PlaylistProgress | null;
    if (finalProgress) {
      this.resolving.delete(finalProgress.batchId);
      finalProgress.finished = true;
      finalProgress.cancelled = controller.signal.aborted && this.players.get(guild.id) === player;
      if (!outcome.ok && finalProgress.matched.length === 0) {
        await showing;
        return responder.show(text(outcome.message));
      }
      pushCard(true);
      await showing;
      if (finalProgress.matched.length === 0 && !finalProgress.cancelled) await responder.show(text('Tidak ada lagu dari playlist ini yang cocok di YouTube Music.'));
      this.dropIfUnused(guild.id, player);
      return;
    }
    const finalSingle = single as { track: TrackInfo; position: number; playingNow: boolean } | null;
    if (finalSingle) return responder.show(addedCard(finalSingle.track, finalSingle.position, finalSingle.playingNow));
    this.dropIfUnused(guild.id, player);
    return responder.show(text(outcome.ok ? 'Lagu tidak ditemukan.' : outcome.message));
  }

  /** A failed first /mulai should not leave the bot sitting silent in voice. */
  private dropIfUnused(guildId: string, player: GuildPlayer): void {
    if (this.players.get(guildId) === player && !player.current && player.queue.length === 0) this.players.destroy(guildId);
  }

  private wire(player: GuildPlayer): void {
    if (this.wired.has(player)) return;
    this.wired.add(player);
    const guildId = player.guildId;
    player.on('trackStart', (track: Track, fresh: boolean) => {
      this.recentPlays.push({ at: Date.now(), seconds: track.durationSec || 0 });
      if (this.recentPlays.length > MAX_RECENT_PLAYS) this.recentPlays.splice(0, this.recentPlays.length - MAX_RECENT_PLAYS);
      this.store.recordPlay(guildId, track.durationSec || 0);
      void this.postNowPlaying(player, fresh);
    });
    player.on('trackError', (track: Track, message: string) => {
      // Silent like the queue's own cards: a skipped song is news for whoever looks, not a reason to ping everyone.
      void this.sendToGuild(guildId, text(`${safeLine(track.title, 150)} tidak bisa diputar, dilewati. ${safeLine(message, 300)}`), true);
    });
    player.on('destroyed', (reason: DestroyReason) => {
      this.lyrics.stopGuild(guildId);
      const ui = this.ui.get(guildId);
      const last = ui?.lastCard;
      if (ui) ui.lastCard = null;
      void last?.edit({ components: [], allowedMentions: NO_PINGS }).catch(() => {});
      // Leaving on its own deserves a word, or the bot just vanishes from voice; silent, like the queue's cards, since
      // whoever reads it later needs no ping. /diem and Berhenti say nothing more: the one who pressed them knows.
      const notice = LEAVE_NOTICE[reason];
      if (notice) void this.sendToGuild(guildId, text(notice), true);
    });
  }

  private async sendToGuild(guildId: string, payload: Payload, silent = false): Promise<Message | null> {
    const channelId = this.ui.get(guildId)?.textChannelId;
    if (!channelId) return null;
    const channel = this.client.channels.cache.get(channelId) ?? (await this.client.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.isSendable()) return null;
    return channel.send(silent ? { ...payload, flags: MessageFlags.SuppressNotifications } : payload).catch((e: unknown) => {
      log.warn('bot', `kirim pesan gagal di ${guildId}`, asError(e));
      return null;
    });
  }

  /**
   * Every song gets its card, so the channel keeps the history of what played. Only a song someone started (from
   * silence, /ganti) notifies; the queue moving on, a skip or a /bebas pick is posted silent (Discord's @silent: shown,
   * no push or sound), otherwise a long session would ping the whole server once per song.
   */
  private async postNowPlaying(player: GuildPlayer, fresh: boolean): Promise<void> {
    const ui = this.uiFor(player.guildId);
    const previous = ui.lastCard;
    ui.lastCard = null;
    // Old cards lose their buttons so the chat is not a wall of dead controls.
    void previous?.edit({ components: [], allowedMentions: NO_PINGS }).catch(() => {});
    const message = await this.sendToGuild(player.guildId, nowPlayingCard(player), !fresh);
    if (message && this.players.get(player.guildId) === player) ui.lastCard = message;
  }

}

function asError(value: unknown): Error | undefined {
  return value instanceof Error ? value : undefined;
}
