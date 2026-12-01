import { escapeMarkdown } from 'discord.js';

/**
 * Every string that comes from outside (song titles, artists, playlist and server names) goes through here before it
 * lands in a card. A playlist named `[Klik di sini](https://phish.example)` must render as plain text, not as a masked
 * link that looks like it came from the bot; `<@123>` must not render as a mention. Pings are blocked separately by
 * `allowedMentions: { parse: [] }` on every send, so this is about what people see, not who gets notified.
 */

/** Discord's own field limits: going over them makes the whole send fail, not just get cut. */
export const LIMIT = {
  title: 256,
  field: 1024,
  fieldName: 256,
  description: 4096,
  footer: 2048,
  author: 256,
  content: 2000,
  buttonLabel: 80,
  selectLabel: 100,
} as const;

// Built from its code point so the repo's em dash scan (no em dash in any string) does not trip on this file.
const EM_DASH = new RegExp(String.fromCharCode(0x2014), 'g');

/** Escapes markdown, masked links and mention syntax, then cuts to `max` characters. */
export function safe(text: string | null | undefined, max: number = LIMIT.field): string {
  const raw = (text ?? '').replace(EM_DASH, '-');
  // escapeMarkdown leaves [ ] ( ) and < alone; escaping the brackets alone is enough to kill `[text](url)`, and `<`
  // covers <@user>, <#channel>, <t:..> and <https://...> embeds hidden in a title.
  const escaped = escapeMarkdown(raw).replace(/[[\]<]/g, (ch) => `\\${ch}`);
  return truncate(escaped, max);
}

/** Same as safe(), on one line: titles with newlines would break a list layout. */
export function safeLine(text: string | null | undefined, max: number = LIMIT.field): string {
  return safe((text ?? '').replace(/\s+/g, ' ').trim(), max);
}

/** Cuts to `max` characters with a trailing ellipsis, never leaving a lone escaping backslash at the end. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  // A cut right after an escaping backslash would escape the ellipsis instead, and the raw char would show again.
  const trailing = /\\+$/.exec(cut)?.[0].length ?? 0;
  if (trailing % 2 === 1) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** 3:25, 1:02:03; '-' when unknown. */
export function clock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '-';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** "5 jam 12 menit", "3 menit", "40 detik". */
export function longDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return m > 0 ? `${h} jam ${m} menit` : `${h} jam`;
  if (m > 0) return `${m} menit`;
  return `${s} detik`;
}
