/**
 * The one way the bot fetches anything (CLAUDE.md rule #8: every outbound fetch has an explicit timeout). Bodies read
 * into memory are capped too: a metadata page that is suddenly 200MB must not take the container's 256MB with it.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  redirect?: 'follow' | 'manual' | 'error';
  /**
   * 'whole' (default): the timeout covers headers AND body, right for JSON/HTML that must arrive in one go.
   * 'headers': only the wait for the response headers is bounded, then the timer is cleared; for audio streams that
   * legitimately flow for minutes (a whole-request timeout cut every song 45s in).
   */
  timeoutScope?: 'whole' | 'headers';
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** Spotify's playlist embed page is ~90KB, an Apple Music playlist page a few hundred KB. */
export const MAX_TEXT_BYTES = 3 * 1024 * 1024;

export const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

export async function fetchWithTimeout(url: string, options: FetchOptions = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const init = { method: options.method ?? 'GET', headers: options.headers, body: options.body, redirect: options.redirect ?? 'follow' } as const;
  if (options.timeoutScope !== 'headers') {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(url, { ...init, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  }
  const headersTimer = new AbortController();
  const timer = setTimeout(() => headersTimer.abort(new Error(`Tidak ada jawaban dalam ${Math.round(timeoutMs / 1000)} detik.`)), timeoutMs);
  timer.unref();
  try {
    return await fetch(url, { ...init, signal: options.signal ? AbortSignal.any([options.signal, headersTimer.signal]) : headersTimer.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Reads a body as text, refusing (and cancelling the download) past `maxBytes`. */
export async function readTextCapped(response: Response, maxBytes = MAX_TEXT_BYTES): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(413, `Respons terlalu besar (${declared} byte).`);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, `Respons terlalu besar (lebih dari ${maxBytes} byte).`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function getText(url: string, options: FetchOptions = {}, maxBytes = MAX_TEXT_BYTES): Promise<string> {
  const response = await fetchWithTimeout(url, options);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(response.status, `${response.status} dari ${new URL(url).host}`);
  }
  return readTextCapped(response, maxBytes);
}

export async function getJson<T>(url: string, options: FetchOptions = {}, maxBytes = MAX_TEXT_BYTES): Promise<T> {
  return JSON.parse(await getText(url, options, maxBytes)) as T;
}
