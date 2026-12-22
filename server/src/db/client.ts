import postgres from 'postgres';
import { SCHEMA_SQL } from './schema';

// Built from discrete PG* fields (not a single postgres://user:pass@host URL) —
// a password containing URL-reserved characters (#, %, @, etc.) silently breaks
// URL parsing before it ever reaches Postgres. Passing an options object instead
// sidesteps that entirely, regardless of what characters end up in the password.
const host = process.env.PGHOST;
const password = process.env.PGPASSWORD;
if (!host || !password) {
  throw new Error('PGHOST/PGPASSWORD are not set: the backend now requires Postgres (see docker-compose.yml).');
}

export const sql = postgres({
  host,
  port: Number(process.env.PGPORT) || 5432,
  database: process.env.PGDATABASE || 'suwwara',
  username: process.env.PGUSER || 'suwwara',
  password,
  // Raise max_connections in docker-compose.yml together with this (it leaves room for pg_dump and a psql).
  max: 5,
  // Seconds. Each open connection holds ~3.5-4MB in Postgres (experiment E2, 2026-12-22), and without this the pool
  // keeps all five open forever after one busy admin page. Quiet minutes now cost one connection's handshake (a few ms
  // on the Docker network) instead of up to ~15MB held for nothing.
  idle_timeout: 60,
});

/** Applies SCHEMA_SQL (idempotent CREATE TABLE IF NOT EXISTS) — called once at boot in index.ts. */
export async function migrate(): Promise<void> {
  await sql.unsafe(SCHEMA_SQL);
}
