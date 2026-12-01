import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { loadConfig, type Config } from './config';
import { SuwwaraBot } from './discord/bot';
import { log } from './log';
import { GuildStore } from './store/guildStore';
import { SuwwaraClient } from './suwwara/client';

/**
 * Boot order matters: config first (a missing token should stop the container with one readable line), then the
 * Suwwara sign-in (a wrong bot password is better found now than at the first /mulai), then Discord.
 */
async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig();
  } catch (error) {
    log.error('boot', error instanceof Error ? error.message : 'konfigurasi tidak valid');
    process.exit(1);
  }

  const suwwara = new SuwwaraClient(config.suwwaraUrl, config.suwwaraUsername, config.suwwaraPassword);
  try {
    await suwwara.signIn();
  } catch (error) {
    // Not fatal: the backend may still be starting after a deploy; the client signs in again on the first 401.
    log.warn('boot', 'login ke Suwwara gagal, dicoba lagi saat dibutuhkan', error instanceof Error ? error : undefined);
  }

  const store = new GuildStore(config.dataDir, config.maxApprovedGuilds);
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates];
  // Message Content is a privileged intent: only asked for when the drop channel is on.
  if (config.dropChannelName) intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  const client = new Client({ intents, partials: [Partials.Channel], allowedMentions: { parse: [] } });
  const bot = new SuwwaraBot(client, config, store, suwwara);
  bot.attach();

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('boot', `${signal} diterima, berhenti`);
    try {
      bot.shutdown();
    } catch (error) {
      log.warn('boot', 'gagal menghentikan pemutar', error instanceof Error ? error : undefined);
    }
    void client
      .destroy()
      .catch(() => {})
      .finally(() => process.exit(0));
    // Leaving voice and closing the gateway should take a second; never hang the container's stop.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => log.error('boot', 'promise tidak tertangani', reason instanceof Error ? reason : undefined));

  await client.login(config.discordToken);
}

void main().catch((error: unknown) => {
  log.error('boot', 'bot gagal menyala', error instanceof Error ? error : undefined);
  process.exit(1);
});
