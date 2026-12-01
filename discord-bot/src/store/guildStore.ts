import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '../log';

/**
 * Which servers may use the bot, plus small per-server play counters (PRD, Monitor bot pilihan B). A JSON file on the
 * bot's own volume instead of a Postgres table: the bot never touches the database, and the file stays tiny because
 * every list in it is capped (20 approved, 200 rejected, a handful pending, 7 days of counters).
 */

export type GuildStatus = 'pending' | 'approved' | 'rejected';

export interface DayStats {
  /** UTC date, YYYY-MM-DD. */
  day: string;
  songs: number;
  seconds: number;
}

export interface GuildRecord {
  id: string;
  name: string;
  status: GuildStatus;
  /** When the bot joined (or was first seen there), ms epoch. */
  joinedAt: number;
  /** When the owner approved/rejected, ms epoch; null while pending. */
  decidedAt: number | null;
  stats: DayStats[];
}

interface FileShape {
  version: 1;
  guilds: GuildRecord[];
}

const KEEP_REJECTED = 200;
/** More pending than this at once looks like an invite link that leaked: new ones are left at once. */
export const MAX_PENDING = 20;
const STATS_DAYS = 7;
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class GuildStore {
  private readonly guilds = new Map<string, GuildRecord>();
  private readonly file: string;

  constructor(
    private readonly dataDir: string,
    private readonly maxApproved: number,
  ) {
    this.file = join(dataDir, 'guilds.json');
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return; // First boot: no file yet.
    }
    try {
      const parsed = JSON.parse(text) as Partial<FileShape>;
      for (const g of parsed.guilds ?? []) {
        if (typeof g?.id !== 'string' || !['pending', 'approved', 'rejected'].includes(g.status)) continue;
        this.guilds.set(g.id, {
          id: g.id,
          name: typeof g.name === 'string' ? g.name.slice(0, 100) : '',
          status: g.status,
          joinedAt: Number(g.joinedAt) || Date.now(),
          decidedAt: g.decidedAt == null ? null : Number(g.decidedAt),
          stats: Array.isArray(g.stats) ? g.stats.slice(-STATS_DAYS) : [],
        });
      }
    } catch (error) {
      // A broken file must not keep the bot down; the owner re-approves from the DMs that follow.
      log.error('guildStore', 'guilds.json rusak, mulai dari kosong', error);
    }
  }

  /** Temp file + rename: a crash mid-write leaves the old file, never half a JSON. */
  private save(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      const body: FileShape = { version: 1, guilds: [...this.guilds.values()] };
      writeFileSync(tmp, JSON.stringify(body));
      renameSync(tmp, this.file);
    } catch (error) {
      log.error('guildStore', 'gagal menyimpan guilds.json', error);
    }
  }

  get(id: string): GuildRecord | undefined {
    return this.guilds.get(id);
  }

  status(id: string): GuildStatus | null {
    return this.guilds.get(id)?.status ?? null;
  }

  isApproved(id: string): boolean {
    return this.status(id) === 'approved';
  }

  list(status?: GuildStatus): GuildRecord[] {
    const all = [...this.guilds.values()];
    return status ? all.filter((g) => g.status === status) : all;
  }

  count(status: GuildStatus): number {
    let n = 0;
    for (const g of this.guilds.values()) if (g.status === status) n++;
    return n;
  }

  /** Room for one more approved server? */
  canApprove(): boolean {
    return this.count('approved') < this.maxApproved;
  }

  /**
   * A new server asks to use the bot. Returns false when it should be left right away (too many pending already).
   * An existing pending record keeps its original join time, so a re-invite does not reset the 24h clock.
   */
  markPending(id: string, name: string, now = Date.now()): boolean {
    const existing = this.guilds.get(id);
    if (existing?.status === 'pending') {
      existing.name = name.slice(0, 100);
      this.save();
      return true;
    }
    if (existing) return false; // approved/rejected are decided; the caller handles those before asking.
    if (this.count('pending') >= MAX_PENDING) return false;
    this.guilds.set(id, { id, name: name.slice(0, 100), status: 'pending', joinedAt: now, decidedAt: null, stats: [] });
    this.save();
    return true;
  }

  /** `force` is for DISCORD_BOOTSTRAP_GUILDS (the owner's own servers), which never wait for the cap. */
  approve(id: string, name: string, now = Date.now(), force = false): boolean {
    const existing = this.guilds.get(id);
    if (existing?.status === 'approved') {
      if (name) existing.name = name.slice(0, 100);
      this.save();
      return true;
    }
    if (!force && !this.canApprove()) return false;
    this.guilds.set(id, {
      id,
      name: (name || existing?.name || '').slice(0, 100),
      status: 'approved',
      joinedAt: existing?.joinedAt ?? now,
      decidedAt: now,
      stats: existing?.stats ?? [],
    });
    this.save();
    return true;
  }

  reject(id: string, name = '', now = Date.now()): void {
    const existing = this.guilds.get(id);
    this.guilds.set(id, {
      id,
      name: (name || existing?.name || '').slice(0, 100),
      status: 'rejected',
      joinedAt: existing?.joinedAt ?? now,
      decidedAt: now,
      stats: [],
    });
    const rejected = this.list('rejected').sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0));
    for (const old of rejected.slice(KEEP_REJECTED)) this.guilds.delete(old.id);
    this.save();
  }

  /** Forget a server entirely (pending that timed out or kicked the bot): a later invite starts fresh. */
  remove(id: string): void {
    if (this.guilds.delete(id)) this.save();
  }

  /** Pending records older than 24h, for the hourly "leave unapproved servers" check. */
  expiredPending(now = Date.now()): GuildRecord[] {
    return this.list('pending').filter((g) => now - g.joinedAt >= PENDING_TTL_MS);
  }

  recordPlay(id: string, seconds: number, now = Date.now()): void {
    const g = this.guilds.get(id);
    if (!g) return;
    const day = dayKey(now);
    let bucket = g.stats.find((s) => s.day === day);
    if (!bucket) {
      bucket = { day, songs: 0, seconds: 0 };
      g.stats.push(bucket);
      g.stats.sort((a, b) => a.day.localeCompare(b.day));
      if (g.stats.length > STATS_DAYS) g.stats.splice(0, g.stats.length - STATS_DAYS);
    }
    bucket.songs += 1;
    bucket.seconds += Math.max(0, Math.round(seconds));
    this.save();
  }

  /** Songs and seconds over the last 7 days for one server. */
  weekTotals(id: string): { songs: number; seconds: number } {
    const g = this.guilds.get(id);
    return (g?.stats ?? []).reduce((acc, s) => ({ songs: acc.songs + s.songs, seconds: acc.seconds + s.seconds }), { songs: 0, seconds: 0 });
  }
}
