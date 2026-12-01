/**
 * Every setting the bot reads, checked once at boot: a missing token or password should stop the container with a
 * readable line in `docker compose logs discord-bot`, not surface later as a confusing 401 in the middle of a song.
 */

export interface Config {
  discordToken: string;
  discordAppId: string;
  /** The only Discord user who can approve servers and use /status. */
  ownerId: string;
  /** Servers approved from the first boot on (the owner's own), no DM needed. */
  bootstrapGuilds: string[];
  /** Channel name where pasted links/titles are queued without a command; '' = off (and no Message Content intent). */
  dropChannelName: string;
  suwwaraUrl: string;
  suwwaraUsername: string;
  suwwaraPassword: string;
  maxActiveGuilds: number;
  maxApprovedGuilds: number;
  maxTrackSec: number;
  dataDir: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} belum diisi di .env (lihat .env.example, bagian Bot Discord).`);
  return value;
}

function positiveInt(name: string, fallback: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} harus bilangan bulat 1 sampai ${max}.`);
  return value;
}

const SNOWFLAKE = /^\d{17,20}$/;

export function loadConfig(): Config {
  const ownerId = required('BOT_OWNER_ID');
  if (!SNOWFLAKE.test(ownerId)) throw new Error('BOT_OWNER_ID harus ID akun Discord (angka 17 sampai 20 digit).');
  const bootstrapGuilds = (process.env.DISCORD_BOOTSTRAP_GUILDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const badGuild = bootstrapGuilds.find((id) => !SNOWFLAKE.test(id));
  if (badGuild) throw new Error(`DISCORD_BOOTSTRAP_GUILDS berisi ID server yang tidak valid: ${badGuild}`);
  const dropChannelName = (process.env.DISCORD_DROP_CHANNEL ?? 'lagu').trim().toLowerCase();

  return {
    discordToken: required('DISCORD_TOKEN'),
    discordAppId: required('DISCORD_APP_ID'),
    ownerId,
    bootstrapGuilds,
    dropChannelName,
    suwwaraUrl: (process.env.SUWWARA_URL ?? 'http://backend:8787').replace(/\/+$/, ''),
    suwwaraUsername: required('SUWWARA_BOT_USERNAME'),
    suwwaraPassword: required('SUWWARA_BOT_PASSWORD'),
    maxActiveGuilds: positiveInt('BOT_MAX_ACTIVE_GUILDS', 3, 10),
    maxApprovedGuilds: positiveInt('BOT_MAX_APPROVED_GUILDS', 20, 90),
    maxTrackSec: positiveInt('BOT_MAX_TRACK_MINUTES', 15, 180) * 60,
    dataDir: process.env.BOT_DATA_DIR ?? '/data',
  };
}
