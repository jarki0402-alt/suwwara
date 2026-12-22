import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { setPriority } from 'node:os';
import type { Writable } from 'node:stream';
import { createAudioResource, StreamType, type AudioResource } from '@discordjs/voice';
import { SongRefusedError, type AudioStream, type SuwwaraClient } from '../suwwara/client';
import { log } from '../log';
import type { Track } from '../types';

/** Discord's free tiers: 64 kbps default, 96 without boost. The source is AAC 128, so more than 128 is pure waste. */
export const MIN_BITRATE_KBPS = 64;
export const MAX_BITRATE_KBPS = 128;
/** Reopens (with Range) after the backend stream breaks mid-song, before the song counts as failed. */
export const MAX_REOPENS = 3;
const STALL_MS = 30_000;

/** Voice channel `bitrate` (bits/s, as discord.js reports it) → the Opus bitrate we encode at. */
export function clampBitrateKbps(bitsPerSec: number | null | undefined): number {
  if (typeof bitsPerSec !== 'number' || !Number.isFinite(bitsPerSec) || bitsPerSec <= 0) return MIN_BITRATE_KBPS;
  return Math.min(MAX_BITRATE_KBPS, Math.max(MIN_BITRATE_KBPS, Math.round(bitsPerSec / 1000)));
}

/**
 * ffmpeg reads ONLY stdin (protocol whitelist = pipe): a song id can never turn into ffmpeg opening a URL or a file.
 * `-application audio` is music mode; `voip` (what many bots end up with) is what makes music sound like a phone call.
 * One encode, no volume filter: listeners use Discord's own User Volume, so there is no decode/re-encode step.
 *
 * `-compression_level 5` (libopus default 10): ~10% less encoder CPU (measured 2026-12-22), a difference Discord's
 * 64-96 kbps voice channels do not carry. Not paced with `-readrate`: it spread the work evenly but cost 2.6x the CPU,
 * every small read waking all of ffmpeg's threads. The bursts are handled by priority instead, see openAudioPipe.
 */
export function ffmpegArgs(bitrateKbps: number): string[] {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-protocol_whitelist', 'pipe',
    '-i', 'pipe:0',
    '-vn', '-ac', '2', '-ar', '48000',
    '-c:a', 'libopus', '-application', 'audio', '-compression_level', '5',
    '-b:a', `${bitrateKbps}k`, '-vbr', 'on', '-frame_duration', '20',
    '-f', 'ogg', 'pipe:1',
  ];
}

/** Above Node's 0 = lower priority: see the spawn in openAudioPipe. */
const FFMPEG_NICE = 10;

export interface AudioPipe {
  resource: AudioResource<Track>;
  /** Indonesian, set when the song failed (refused, network gone, ffmpeg died); null when it simply ended or was killed. */
  readonly failure: string | null;
  /** True when the failure was the backend refusing the song (not a network problem). */
  readonly refused: boolean;
  /** Stops everything for this song: aborts the fetch and SIGKILLs ffmpeg. Idempotent. */
  kill(): void;
}

class StallError extends Error {}

/**
 * Starts streaming one song: backend bytes → ffmpeg stdin, ffmpeg stdout (Ogg Opus) → Discord. Returns at once; the
 * AudioPlayer sits in Buffering until the first Opus page arrives, and goes Idle when ffmpeg's stdout ends (normal end,
 * failure or kill alike). The caller reads `failure` at that point to tell them apart.
 */
export function openAudioPipe(suwwara: SuwwaraClient, track: Track, bitrateKbps: number): AudioPipe {
  const abort = new AbortController();
  let failure: string | null = null;
  let refused = false;
  let killed = false;
  let stderrTail = '';

  const ffmpeg: ChildProcessWithoutNullStreams = spawn('ffmpeg', ffmpegArgs(bitrateKbps), { stdio: ['pipe', 'pipe', 'pipe'] });
  // A late voice packet is a hiccup every listener hears; ffmpeg only has to stay ahead of playback, which it does
  // on a small share of a core. So whenever both want the CPU, the kernel runs Node first. Lowering one's own
  // child's priority needs no capability (the container drops them all); a failure only costs this hint.
  if (ffmpeg.pid !== undefined) {
    try {
      setPriority(ffmpeg.pid, FFMPEG_NICE);
    } catch {
      // ignored, see above
    }
  }

  const kill = () => {
    if (killed) return;
    killed = true;
    abort.abort();
    ffmpeg.stdin.destroy();
    // SIGKILL, not SIGTERM: the container has pids_limit 64 and a half-dead encoder per skip would add up.
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill('SIGKILL');
  };
  const fail = (message: string, error?: unknown) => {
    if (killed) return;
    failure ??= message;
    log.warn('player', `${track.videoId} gagal: ${message}`, error);
    kill();
  };

  ffmpeg.on('error', (error) => fail('Pemutar audio (ffmpeg) tidak bisa dijalankan.', error));
  // EPIPE when ffmpeg dies first: the exit handler below reports it, this only keeps the error from crashing Node.
  ffmpeg.stdin.on('error', () => {});
  ffmpeg.stdout.on('error', () => {});
  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
  });
  ffmpeg.on('exit', (code, signal) => {
    if (!killed && code !== 0) fail('Audio lagu ini tidak bisa diproses.', new Error(`ffmpeg exit ${code ?? signal}: ${stderrTail.trim()}`));
  });

  const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.OggOpus, metadata: track });

  void feed(suwwara, track.videoId, ffmpeg.stdin, abort.signal).then(
    () => {
      if (!killed) ffmpeg.stdin.end();
    },
    (error: unknown) => {
      if (killed || abort.signal.aborted) return;
      if (error instanceof SongRefusedError) {
        refused = true;
        fail(error.message || 'YouTube tidak mengizinkan lagu ini diputar.', error);
      } else {
        fail('Lagu ini gagal dimuat dari Suwwara, dilewati.', error);
      }
    },
  );

  return {
    resource,
    get failure() {
      return failure;
    },
    get refused() {
      return refused;
    },
    kill,
  };
}

/**
 * Copies the song's bytes into ffmpeg, reopening with Range from the last byte written when the stream breaks. The
 * m4a byte stream just continues, so ffmpeg never notices. The reopen budget resets whenever a reopen made progress:
 * a long pause can let the backend's socket go idle and drop, which is not the song being broken.
 */
async function feed(suwwara: SuwwaraClient, videoId: string, stdin: Writable, signal: AbortSignal): Promise<void> {
  let written = 0;
  let totalBytes: number | null = null;
  let reopensLeft = MAX_REOPENS;
  let lastError: unknown = null;
  for (;;) {
    if (signal.aborted) return;
    let stream: AudioStream;
    try {
      stream = await suwwara.openAudio(videoId, written, signal);
    } catch (error) {
      if (error instanceof SongRefusedError || signal.aborted) throw error;
      if (reopensLeft <= 0 || written === 0) throw error;
      lastError = error;
      reopensLeft -= 1;
      continue;
    }
    totalBytes ??= stream.totalBytes !== null && written === 0 ? stream.totalBytes : totalBytes;
    const startedAt = written;
    try {
      await copy(stream.body, stdin, signal, (n) => {
        written += n;
      });
      // A clean end before the advertised size is a cut connection that happened to close politely.
      if (totalBytes !== null && written < totalBytes) throw new Error(`stream ended at ${written}/${totalBytes}`);
      return;
    } catch (error) {
      if (signal.aborted || error instanceof SongRefusedError) throw error;
      if (stdin.destroyed || stdin.writableEnded) throw error; // ffmpeg is gone, no reopen can help
      lastError = error;
      if (written > startedAt) reopensLeft = MAX_REOPENS;
      if (reopensLeft <= 0) throw lastError;
      reopensLeft -= 1;
      log.warn('player', `${videoId}: aliran audio terputus di byte ${written}, disambung lagi`, error);
    }
  }
}

async function copy(body: ReadableStream<Uint8Array>, stdin: Writable, signal: AbortSignal, onBytes: (n: number) => void): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await readWithStall(reader);
      if (done) return;
      if (signal.aborted) return;
      if (stdin.destroyed) throw new Error('ffmpeg stdin closed');
      onBytes(value.byteLength);
      // Backpressure: while Discord is paused ffmpeg's stdout is not drained, so ffmpeg stops reading, so we stop
      // reading the backend. Nothing piles up in this process's memory.
      if (!stdin.write(value)) await drained(stdin);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** No bytes for 30s = the backend or YouTube stalled; cancel and let the caller reopen with Range. */
async function readWithStall(reader: ReadableStreamDefaultReader<Uint8Array>): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  let timer: NodeJS.Timeout | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StallError('no audio bytes for 30s')), STALL_MS);
    timer.unref();
  });
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}

function drained(stream: Writable): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stream.off('drain', done);
      stream.off('close', done);
      stream.off('error', done);
      resolve();
    };
    stream.on('drain', done);
    stream.on('close', done);
    stream.on('error', done);
  });
}
