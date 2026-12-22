import { log } from '../log';

const TICK_MS = 100;
/** 10 voice packets late: well past what Discord's jitter buffer hides. */
const REPORT_OVER_MS = 200;

/**
 * @discordjs/voice sends one Opus packet every 20 ms from a JavaScript timer, so anything that holds this process up
 * (a long synchronous parse, a big GC, the CPU taken away on the shared-core VM) reaches every listener as a hiccup.
 * Each hold-up while a song is audible gets a log line, so a reported hiccup can be matched to one, or to none, which
 * points at the network or Discord instead (2026-12-22: "tersendat 1 detik lalu lanjut", cause not yet proven).
 * Runs only while a player exists (PlayerManager), so an idle bot pays nothing.
 */
export class StallWatch {
  private timer: NodeJS.Timeout | null = null;
  private last = 0;

  constructor(private readonly audible: () => boolean) {}

  start(): void {
    if (this.timer) return;
    this.last = performance.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const now = performance.now();
    const late = now - this.last - TICK_MS;
    this.last = now;
    if (late >= REPORT_OVER_MS && this.audible()) {
      log.warn('player', `proses bot tertahan ${Math.round(late)} ms saat memutar (pendengar mendengar suara tersendat)`);
    }
  }
}
