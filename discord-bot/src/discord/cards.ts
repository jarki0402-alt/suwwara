import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type MessageActionRowComponentBuilder,
  type MessageMentionOptions,
} from 'discord.js';
import type { GuildPlayer } from '../player/GuildPlayer';
import { clock, LIMIT, longDuration, safe, safeLine } from '../security/text';
import type { CollectionInfo, SkippedTrack, SourceName, Track, TrackInfo } from '../types';

/**
 * Every card the bot shows (design: Kartu Bot Suwwara canvas). No emoji anywhere: buttons are text labels, colours
 * come from the link's source, not from the cover art (that would need an image decoder in a 256MB container).
 */

/** On every send/edit: a title like "@everyone" or a playlist owner "<@&role>" must never ping anyone. */
export const NO_PINGS: MessageMentionOptions = { parse: [] };

export type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

export interface Payload {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: Row[];
  allowedMentions: MessageMentionOptions;
}

export const SUWWARA_ORANGE = 0xff8a4c;
const COLOR: Record<SourceName, number> = {
  youtube: 0xe5484d,
  ytmusic: 0xe5484d,
  spotify: 0x1db954,
  apple: 0xfa2d48,
  deezer: 0xa238ff,
  soundcloud: 0xff5500,
  other: SUWWARA_ORANGE,
  search: SUWWARA_ORANGE,
};
export const COLOR_PENDING = 0xf5a524;
export const COLOR_OK = 0x30a46c;
export const COLOR_BAD = 0xe5484d;

const SOURCE_LABEL: Record<SourceName, string> = {
  youtube: 'YouTube',
  ytmusic: 'YouTube Music',
  spotify: 'Spotify',
  apple: 'Apple Music',
  deezer: 'Deezer',
  soundcloud: 'SoundCloud',
  other: 'link',
  search: 'pencarian',
};

const KIND_LABEL: Record<CollectionInfo['kind'], string> = {
  playlist: 'Playlist',
  album: 'Album',
  artist: 'Artis',
  mix: 'Mix',
};

export function sourceColor(source: SourceName): number {
  return COLOR[source] ?? SUWWARA_ORANGE;
}

export function sourceLabel(source: SourceName): string {
  return SOURCE_LABEL[source] ?? 'link';
}

export function watchUrl(videoId: string): string {
  return `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/** Only https images: an http or data: URL makes Discord reject the whole embed. */
function image(url: string | null | undefined): string | null {
  return url && /^https:\/\//i.test(url) ? url : null;
}

/** Only https links in titles, same reason, and nothing that is not a URL at all. */
function link(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function requester(track: Track): string {
  return track.requestedBy ? `<@${track.requestedBy}>` : 'Mode bebas';
}

function songLine(track: TrackInfo, max = 120): string {
  return `${safeLine(track.title, max)} · ${safeLine(track.artist, 80)}`;
}

export function text(content: string, components: Row[] = []): Payload {
  return { content: content.slice(0, LIMIT.content), embeds: [], components, allowedMentions: NO_PINGS };
}

function button(id: string, label: string, style = ButtonStyle.Secondary, disabled = false): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
}

export function row(...buttons: ButtonBuilder[]): Row {
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...buttons);
}

/** The "Sedang diputar" card, shown on every track start and by /lagu. */
export function nowPlayingCard(player: GuildPlayer, withButtons = true): Payload {
  const track = player.current;
  if (!track) return text('Belum ada lagu yang diputar.');
  const embed = new EmbedBuilder()
    .setColor(sourceColor(track.source))
    .setAuthor({ name: `Sedang diputar · dari ${sourceLabel(track.source)}` })
    .setTitle(safeLine(track.title, LIMIT.title) || 'Tanpa judul')
    .setURL(watchUrl(track.videoId))
    .setDescription(safe(track.artist, LIMIT.description) || null);
  const thumb = image(track.thumbnail);
  if (thumb) embed.setThumbnail(thumb);
  const fields = [
    { name: 'Durasi', value: clock(track.durationSec), inline: true },
    { name: 'Diminta oleh', value: requester(track), inline: true },
  ];
  if (track.durationSec > 0) {
    // Discord's own client keeps "in 2 minutes" ticking, so the card never needs a per-second edit (edits are rate
    // limited per message).
    const remaining = Math.max(0, track.durationSec - player.positionSec());
    const endUnix = Math.round(Date.now() / 1000 + remaining);
    fields.push({ name: 'Selesai', value: player.paused ? 'Dijeda' : `<t:${endUnix}:R>`, inline: true });
  }
  const next = player.queue[0];
  fields.push({ name: 'Berikutnya', value: next ? songLine(next) : 'Belum ada', inline: false });
  embed.addFields(fields);
  embed.setFooter({
    text: `Antrean ${player.queue.length} lagu · Mode bebas ${player.bebas ? 'nyala' : 'mati'} · ${player.bitrateKbps} kbps`,
  });
  return { content: '', embeds: [embed], components: withButtons ? [playerButtons(player)] : [], allowedMentions: NO_PINGS };
}

export function playerButtons(player: GuildPlayer): Row {
  return row(
    button('np:pause', player.paused ? 'Lanjut' : 'Jeda'),
    button('np:skip', 'Lewati'),
    button('np:stop', 'Berhenti', ButtonStyle.Danger),
    button('np:bebas', 'Bebas', player.bebas ? ButtonStyle.Primary : ButtonStyle.Secondary),
    button('np:lyrics', 'Lirik'),
  );
}

/** Reply for a single song from /mulai or /ganti: the "Sedang diputar" card follows in the channel when it starts. */
export function addedCard(track: TrackInfo, position: number, playingNow: boolean): Payload {
  const embed = new EmbedBuilder()
    .setColor(sourceColor(track.source))
    .setAuthor({ name: `${playingNow ? 'Diputar' : 'Masuk antrean'} · dari ${sourceLabel(track.source)}` })
    .setTitle(safeLine(track.title, LIMIT.title) || 'Tanpa judul')
    .setURL(watchUrl(track.videoId))
    .setDescription(safe(track.artist, LIMIT.description) || null)
    .addFields({ name: 'Durasi', value: clock(track.durationSec), inline: true });
  if (!playingNow && position > 0) embed.addFields({ name: 'Posisi antrean', value: String(position), inline: true });
  const thumb = image(track.thumbnail);
  if (thumb) embed.setThumbnail(thumb);
  return { content: '', embeds: [embed], components: [], allowedMentions: NO_PINGS };
}

export interface PlaylistProgress {
  info: CollectionInfo;
  batchId: string;
  matched: TrackInfo[];
  skipped: SkippedTrack[];
  done: number;
  total: number;
  finished: boolean;
  cancelled: boolean;
  /** Songs refused because the queue was full. */
  overflow: number;
}

export function playlistCard(p: PlaylistProgress): Payload {
  const { info } = p;
  const embed = new EmbedBuilder()
    .setColor(sourceColor(info.source))
    .setAuthor({ name: `${KIND_LABEL[info.kind] ?? 'Playlist'} ditambahkan · dari ${sourceLabel(info.source)}` })
    .setTitle(safeLine(info.name, LIMIT.title) || 'Tanpa nama');
  const url = link(info.url);
  if (url) embed.setURL(url);
  if (info.owner) embed.setDescription(safe(info.owner, LIMIT.description));
  const cover = image(info.cover);
  if (cover) embed.setThumbnail(cover);

  const listed = `${info.totalTracks} lagu${info.truncated ? ' (diambil 100 pertama)' : ''}`;
  const total = p.total || info.totalTracks;
  const matchText = p.cancelled
    ? `Dibatalkan, ${p.matched.length} dari ${total}`
    : p.finished
      ? `${p.matched.length} dari ${total}`
      : `Mencocokkan ${p.done} dari ${total}`;
  const fields = [
    { name: 'Lagu', value: listed, inline: true },
    { name: 'Durasi', value: info.totalDurationSec > 0 ? longDuration(info.totalDurationSec) : '-', inline: true },
    { name: 'Cocok di YouTube Music', value: matchText, inline: true },
  ];
  if (p.matched.length > 0) {
    const first = p.matched.slice(0, 5).map((t, i) => `${i + 1}. ${songLine(t, 80)}`).join('\n');
    fields.push({ name: 'Lagu pertama', value: first.slice(0, LIMIT.field), inline: false });
  }
  if (p.skipped.length > 0) {
    const shown = p.skipped.slice(0, 5).map((t) => `${safeLine(t.title, 80)} · ${safeLine(t.artist, 60)}`);
    if (p.skipped.length > 5) shown.push(`dan ${p.skipped.length - 5} lainnya`);
    fields.push({ name: 'Tidak ditemukan, dilewati', value: shown.join('\n').slice(0, LIMIT.field), inline: false });
  }
  if (p.overflow > 0) fields.push({ name: 'Antrean penuh', value: `${p.overflow} lagu tidak masuk (maks. 300).`, inline: false });
  embed.addFields(fields);
  const components = p.cancelled
    ? []
    : [row(button('pl:queue', 'Lihat antrean'), button(`pl:cancel:${p.batchId}`, 'Batalkan playlist', ButtonStyle.Danger))];
  return { content: '', embeds: [embed], components, allowedMentions: NO_PINGS };
}

export const QUEUE_PAGE_SIZE = 10;

export function queueCard(player: GuildPlayer, page: number): Payload {
  const queue = player.queue;
  const pages = Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const embed = new EmbedBuilder().setColor(SUWWARA_ORANGE).setTitle('Antrean');
  const lines: string[] = [];
  if (player.current) lines.push(`Sedang diputar: ${songLine(player.current)} · ${requester(player.current)}`, '');
  const slice = queue.slice(p * QUEUE_PAGE_SIZE, (p + 1) * QUEUE_PAGE_SIZE);
  slice.forEach((t, i) => {
    lines.push(`${p * QUEUE_PAGE_SIZE + i + 1}. ${songLine(t, 90)} · ${clock(t.durationSec)} · ${requester(t)}`);
  });
  if (queue.length === 0) lines.push('Antrean kosong.');
  embed.setDescription(lines.join('\n').slice(0, LIMIT.description));
  const totalSec = queue.reduce((sum, t) => sum + (t.durationSec || 0), 0);
  embed.setFooter({
    text: `${queue.length} lagu · ${longDuration(totalSec)} · Halaman ${p + 1} dari ${pages} · Mode bebas ${player.bebas ? 'nyala' : 'mati'}`,
  });
  const components =
    pages > 1 ? [row(button(`q:${p - 1}`, 'Sebelumnya', ButtonStyle.Secondary, p === 0), button(`q:${p + 1}`, 'Berikutnya', ButtonStyle.Secondary, p >= pages - 1))] : [];
  return { content: '', embeds: [embed], components, allowedMentions: NO_PINGS };
}

export { button };
