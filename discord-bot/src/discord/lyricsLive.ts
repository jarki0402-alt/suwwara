import { ButtonStyle, EmbedBuilder, MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { log } from '../log';
import type { GuildPlayer } from '../player/GuildPlayer';
import { lyricsWindow, pagePlain, parseLrc, type LrcLine } from '../player/lyrics';
import { LIMIT, safe, safeLine } from '../security/text';
import type { SuwwaraClient } from '../suwwara/client';
import { button, NO_PINGS, row, SUWWARA_ORANGE, text, watchUrl } from './cards';

/**
 * Running lyrics as an ephemeral reply (PRD, Tampilan: Lirik berjalan). Discord rate limits message edits, so the
 * reply is edited only when the sung line changes and never more than once per 1.5s; a fast rap line may be skipped,
 * which is the accepted trade-off. Interaction tokens die after 15 minutes, hence the 14 minute stop.
 */

type LyricsInteraction = ButtonInteraction | ChatInputCommandInteraction;

const TICK_MS = 500;
const MIN_EDIT_GAP_MS = 1500;
const MAX_SESSION_MS = 14 * 60 * 1000;
const MAX_SESSIONS_PER_GUILD = 5;

interface Session {
  timer: NodeJS.Timeout;
  stop: (message: string | null) => void;
}

function renderWindow(title: string, lines: LrcLine[], pos: number): string {
  const w = lyricsWindow(lines, pos);
  const out: string[] = [`**${safeLine(title, 200)}**`, ''];
  const show = (s: string) => safeLine(s, 300) || '...';
  for (const b of w.before) out.push(`-# ${show(b)}`);
  if (w.current !== null) out.push(`**${show(w.current)}**`);
  else out.push('-# ...');
  for (const a of w.after) out.push(show(a));
  return out.join('\n').slice(0, LIMIT.content);
}

export class LyricsSessions {
  /** guildId → userId → session. Bounded: 5 per server, and servers playing are capped by PlayerManager. */
  private readonly sessions = new Map<string, Map<string, Session>>();

  constructor(private readonly suwwara: SuwwaraClient) {}

  stopGuild(guildId: string): void {
    for (const s of [...(this.sessions.get(guildId)?.values() ?? [])]) s.stop(null);
    this.sessions.delete(guildId);
  }

  stopUser(guildId: string, userId: string): void {
    this.sessions.get(guildId)?.get(userId)?.stop(null);
  }

  async start(interaction: LyricsInteraction, player: GuildPlayer | undefined, isAlive: () => boolean): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const track = player?.current;
    if (!player || !track) {
      await interaction.editReply(text('Belum ada lagu yang diputar.'));
      return;
    }
    let payload;
    try {
      payload = await this.suwwara.lyrics(track.videoId);
    } catch (error) {
      log.warn('lyrics', 'gagal mengambil lirik', error);
      await interaction.editReply(text('Lirik tidak bisa diambil sekarang. Coba lagi sebentar lagi.'));
      return;
    }
    if (payload.type === 'plain') {
      await interaction.editReply(plainPage(track.videoId, track.title, payload.text, 0));
      return;
    }
    const lines = payload.type === 'synced' ? parseLrc(payload.lrc) : [];
    if (lines.length === 0) {
      await interaction.editReply(text('Lirik belum tersedia untuk lagu ini.'));
      return;
    }

    const guildId = player.guildId;
    const userId = interaction.user.id;
    let perGuild = this.sessions.get(guildId);
    if (!perGuild) {
      perGuild = new Map();
      this.sessions.set(guildId, perGuild);
    }
    perGuild.get(userId)?.stop(null);
    if (perGuild.size >= MAX_SESSIONS_PER_GUILD) {
      await interaction.editReply(text('Sudah ada 5 orang yang mengikuti lirik berjalan di server ini. Coba lagi nanti.'));
      return;
    }

    const startedAt = Date.now();
    const videoId = track.videoId;
    const closeRow = row(button('ly:close', 'Tutup', ButtonStyle.Secondary));
    let lastIndex = Number.NaN;
    let lastEdit = 0;
    let busy = false;
    let stopped = false;
    const sessions = perGuild;

    const session: Session = {
      timer: setInterval(() => tick(), TICK_MS),
      stop: (message) => {
        if (stopped) return;
        stopped = true;
        clearInterval(session.timer);
        if (sessions.get(userId) === session) sessions.delete(userId);
        if (sessions.size === 0 && this.sessions.get(guildId) === sessions) this.sessions.delete(guildId);
        if (message) interaction.editReply(text(message)).catch(() => {});
      },
    };
    session.timer.unref();
    sessions.set(userId, session);

    const tick = () => {
      if (stopped || busy) return;
      if (!isAlive() || player.current?.videoId !== videoId) {
        session.stop('Lagu sudah berganti. Tekan Lirik lagi.');
        return;
      }
      if (Date.now() - startedAt >= MAX_SESSION_MS) {
        session.stop('Lirik berjalan berhenti setelah 14 menit. Tekan Lirik lagi.');
        return;
      }
      const index = lyricsWindow(lines, player.positionSec()).index;
      if (index === lastIndex || Date.now() - lastEdit < MIN_EDIT_GAP_MS) return;
      busy = true;
      lastEdit = Date.now();
      interaction
        .editReply({ content: renderWindow(track.title, lines, player.positionSec()), embeds: [], components: [closeRow], allowedMentions: NO_PINGS })
        .then(() => {
          lastIndex = index;
        })
        .catch((error: unknown) => {
          // Token expired or the user dismissed the message: nothing left to edit.
          log.warn('lyrics', 'edit lirik gagal, sesi dihentikan', error instanceof Error ? error : undefined);
          session.stop(null);
        })
        .finally(() => {
          busy = false;
        });
    };
    tick();
  }
}

export function plainPage(videoId: string, title: string, lyrics: string, page: number): ReturnType<typeof text> {
  const pages = pagePlain(lyrics);
  if (pages.length === 0) return text('Lirik belum tersedia untuk lagu ini.');
  const p = Math.min(Math.max(0, page), pages.length - 1);
  const embed = new EmbedBuilder()
    .setColor(SUWWARA_ORANGE)
    .setTitle(safeLine(title, LIMIT.title) || 'Lirik')
    .setURL(watchUrl(videoId))
    .setDescription(safe(pages[p], LIMIT.description))
    .setFooter({ text: `Lirik tanpa sinkron · Halaman ${p + 1} dari ${pages.length}` });
  const components =
    pages.length > 1
      ? [
          row(
            button(`ly:p:${videoId}:${p - 1}`, 'Sebelumnya', ButtonStyle.Secondary, p === 0),
            button(`ly:p:${videoId}:${p + 1}`, 'Berikutnya', ButtonStyle.Secondary, p >= pages.length - 1),
          ),
        ]
      : [];
  return { content: '', embeds: [embed], components, allowedMentions: NO_PINGS };
}
