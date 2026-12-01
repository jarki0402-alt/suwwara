/**
 * One-line logs for `docker compose logs discord-bot`. Never pass a token, password, cookie or full message content
 * here: the log is the first thing pasted when asking for help.
 */
type Level = 'info' | 'warn' | 'error';

function write(level: Level, scope: string, message: string, extra?: unknown): void {
  const tail = extra instanceof Error ? ` (${extra.message})` : extra !== undefined ? ` ${JSON.stringify(extra)}` : '';
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${scope}: ${message}${tail}`;
  // eslint-disable-next-line no-console
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
}

export const log = {
  info: (scope: string, message: string, extra?: unknown) => write('info', scope, message, extra),
  warn: (scope: string, message: string, extra?: unknown) => write('warn', scope, message, extra),
  error: (scope: string, message: string, extra?: unknown) => write('error', scope, message, extra),
};
