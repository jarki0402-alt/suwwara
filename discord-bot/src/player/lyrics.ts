/**
 * Lyrics shaping for /lirik. Pure functions only: the Discord layer decides how often to re-render (message edits are
 * rate limited by Discord, so this never runs on a timer of its own).
 */

export interface LrcLine {
  timeSec: number;
  text: string;
}

const LEADING_TIME_TAG = /^\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/;
// Enhanced LRC puts per-word times inside the text (<00:12.34>); they are karaoke data, not words.
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

export function parseLrc(lrc: string): LrcLine[] {
  const lines: LrcLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const times: number[] = [];
    let rest = raw.trim();
    // A line can carry several timestamps when the same words come back (a chorus): "[00:12.00][01:30.50]Hey".
    for (;;) {
      const match = LEADING_TIME_TAG.exec(rest);
      if (!match) break;
      const minutes = Number(match[1]);
      const seconds = Number((match[2] ?? '0').replace(':', '.'));
      if (Number.isFinite(minutes) && Number.isFinite(seconds)) times.push(minutes * 60 + seconds);
      rest = rest.slice(match[0].length);
    }
    // Lines without a time tag are metadata ([ar:], [offset:]) or junk; offsets are ignored on purpose, the sources
    // the backend uses (LRCLIB and friends) already bake them in.
    if (times.length === 0) continue;
    const text = rest.replace(WORD_TAG, '').replace(/\s+/g, ' ').trim();
    for (const timeSec of times) lines.push({ timeSec, text });
  }
  // Stable sort keeps the source's order for equal timestamps.
  return lines.map((line, i) => ({ line, i })).sort((a, b) => a.line.timeSec - b.line.timeSec || a.i - b.i).map(({ line }) => line);
}

/** The line being sung at `positionSec`, with 2 lines of context on each side. index = -1 before the first line. */
export function lyricsWindow(
  lines: LrcLine[],
  positionSec: number,
): { before: string[]; current: string | null; after: string[]; index: number } {
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i]?.timeSec ?? Infinity) <= positionSec) index = i;
    else break;
  }
  const before = index > 0 ? lines.slice(Math.max(0, index - 2), index).map((l) => l.text) : [];
  const current = index >= 0 ? (lines[index]?.text ?? null) : null;
  const after = lines.slice(index + 1, index + 3).map((l) => l.text);
  return { before, current, after, index };
}

/**
 * Splits plain lyrics into pages that fit one embed description (4096 max, 3900 leaves room for a footer line).
 * Breaks between lines, never mid-line, unless a single line is longer than a page.
 */
export function pagePlain(text: string, maxChars = 3900): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const pages: string[] = [];
  let page = '';
  const flush = () => {
    const trimmed = page.replace(/\n+$/, '');
    if (trimmed.trim()) pages.push(trimmed);
    page = '';
  };
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    let line = rawLine.trimEnd();
    while (line.length > limit) {
      flush();
      pages.push(line.slice(0, limit));
      line = line.slice(limit);
    }
    const next = page ? `${page}\n${line}` : line;
    if (next.length > limit) {
      flush();
      page = line;
    } else {
      page = next;
    }
  }
  flush();
  return pages;
}
