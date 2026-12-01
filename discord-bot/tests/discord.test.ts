import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/security/rateLimit';
import { clock, LIMIT, longDuration, safe, safeLine, truncate } from '../src/security/text';
import { GuildStore, MAX_PENDING, PENDING_TTL_MS } from '../src/store/guildStore';

describe('safe()', () => {
  it('neutralises masked links, mentions and markdown', () => {
    const out = safe('[klik](https://phish.example) **tebal** <@123> @everyone');
    expect(out).not.toMatch(/(^|[^\\])\[klik/);
    expect(out).toContain('\\[klik\\]');
    expect(out).toContain('\\*\\*tebal\\*\\*');
    expect(out).toContain('\\<@123>');
  });

  it('cuts to the field limit with an ellipsis and never ends on a lone backslash', () => {
    const long = 'a'.repeat(300);
    expect(safe(long, LIMIT.title)).toHaveLength(LIMIT.title);
    expect(safe(long, LIMIT.title).endsWith('…')).toBe(true);
    const cut = truncate('abcd\\*efgh', 6);
    expect(cut).toBe('abcd…');
    expect(safe('*'.repeat(10), 7).length).toBeLessThanOrEqual(7);
  });

  it('replaces em dashes from outside text and handles empty input', () => {
    expect(safe(`a ${String.fromCharCode(0x2014)} b`)).toBe('a - b');
    expect(safe(null)).toBe('');
    expect(safeLine('baris\nkedua')).toBe('baris kedua');
  });

  it('formats durations', () => {
    expect(clock(205)).toBe('3:25');
    expect(clock(3723)).toBe('1:02:03');
    expect(clock(0)).toBe('-');
    expect(longDuration(5 * 3600 + 12 * 60)).toBe('5 jam 12 menit');
    expect(longDuration(40)).toBe('40 detik');
  });
});

describe('RateLimiter', () => {
  const limiters: RateLimiter[] = [];
  afterEach(() => limiters.splice(0).forEach((l) => l.stop()));

  it('allows 5 per 10s per user, then refuses until the window passes', () => {
    const l = new RateLimiter(5, 10_000);
    limiters.push(l);
    for (let i = 0; i < 5; i++) expect(l.hit('u', 1_000 + i)).toBe(true);
    expect(l.hit('u', 1_010)).toBe(false);
    expect(l.hit('other', 1_010)).toBe(true);
    expect(l.hit('u', 11_001)).toBe(true);
  });

  it('keeps the map bounded and sweeps idle keys', () => {
    const l = new RateLimiter(5, 10_000, 3);
    limiters.push(l);
    for (let i = 0; i < 10; i++) l.hit(`k${i}`, 0);
    expect(l.size).toBe(3);
    l.sweep(20_000);
    expect(l.size).toBe(0);
  });
});

describe('GuildStore', () => {
  const dirs: string[] = [];
  const fresh = (max = 2) => {
    const dir = mkdtempSync(join(tmpdir(), 'guilds-'));
    dirs.push(dir);
    return { dir, store: new GuildStore(dir, max) };
  };
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  it('moves pending to approved and persists across a reload', () => {
    const { dir, store } = fresh();
    expect(store.markPending('1', 'Satu', 1_000)).toBe(true);
    expect(store.status('1')).toBe('pending');
    expect(store.approve('1', 'Satu', 2_000)).toBe(true);
    expect(store.isApproved('1')).toBe(true);
    const reloaded = new GuildStore(dir, 2);
    expect(reloaded.get('1')).toMatchObject({ status: 'approved', joinedAt: 1_000, decidedAt: 2_000 });
    expect(JSON.parse(readFileSync(join(dir, 'guilds.json'), 'utf8')).guilds).toHaveLength(1);
  });

  it('caps approved servers, except bootstrap ones', () => {
    const { store } = fresh(2);
    expect(store.approve('a', 'A')).toBe(true);
    expect(store.approve('b', 'B')).toBe(true);
    expect(store.approve('c', 'C')).toBe(false);
    expect(store.canApprove()).toBe(false);
    expect(store.approve('c', 'C', Date.now(), true)).toBe(true);
    expect(store.count('approved')).toBe(3);
  });

  it('rejects, keeps rejected decided, and keeps only the 200 newest rejected', () => {
    const { store } = fresh();
    store.markPending('x', 'X');
    store.reject('x');
    expect(store.status('x')).toBe('rejected');
    expect(store.markPending('x', 'X')).toBe(false);
    for (let i = 0; i < 210; i++) store.reject(`r${i}`, '', 10_000 + i);
    expect(store.count('rejected')).toBe(200);
    expect(store.status('r0')).toBeNull();
    expect(store.status('r209')).toBe('rejected');
  });

  it('limits pending, expires after 24h, and keeps the first join time', () => {
    const { store } = fresh();
    for (let i = 0; i < MAX_PENDING; i++) expect(store.markPending(`p${i}`, 'P', 0)).toBe(true);
    expect(store.markPending('extra', 'E', 0)).toBe(false);
    expect(store.markPending('p0', 'P baru', 5_000)).toBe(true);
    expect(store.get('p0')?.joinedAt).toBe(0);
    expect(store.expiredPending(PENDING_TTL_MS - 1)).toHaveLength(0);
    expect(store.expiredPending(PENDING_TTL_MS)).toHaveLength(MAX_PENDING);
    store.remove('p0');
    expect(store.status('p0')).toBeNull();
  });

  it('counts plays per day and keeps 7 days', () => {
    const { store } = fresh();
    store.approve('g', 'G');
    const day = 24 * 60 * 60 * 1000;
    for (let d = 0; d < 9; d++) store.recordPlay('g', 200, d * day);
    store.recordPlay('g', 100, 8 * day);
    expect(store.get('g')?.stats).toHaveLength(7);
    expect(store.weekTotals('g')).toEqual({ songs: 8, seconds: 1500 });
  });
});
