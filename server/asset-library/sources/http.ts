// Polite HTTP for licence verification and downloads: a generic client name
// (no personal data), a timeout, and a minimum gap between requests per host.
export type FetchLike = typeof fetch;

export const USER_AGENT = 'BluCut-local-asset-library/0.1 (personal offline video editor)';

const lastRequestAt = new Map<string, number>();
let pacingEnabled = true;

/** Tests with mocked fetch turn the politeness delay off; live runs never do. */
export function setHttpPacingForTests(enabled: boolean): void {
  pacingEnabled = enabled;
}

export interface HttpOptions {
  readonly fetchImpl?: FetchLike;
  readonly minGapMs?: number;
  readonly timeoutMs?: number;
  /** Attempts when the server answers 429/503 (default 3). */
  readonly retries?: number;
}

async function pace(url: string, minGapMs: number): Promise<void> {
  if (minGapMs <= 0 || !pacingEnabled) return;
  const host = new URL(url).host;
  const wait = (lastRequestAt.get(host) ?? 0) + minGapMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt.set(host, Date.now());
}

export async function httpGet(url: string, options: HttpOptions = {}): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = Math.max(1, options.retries ?? 3);
  for (let attempt = 1; ; attempt += 1) {
    await pace(url, options.minGapMs ?? 0);
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      redirect: 'follow',
    });
    if ((res.status !== 429 && res.status !== 503) || attempt >= attempts) return res;
    // Rate limited: wait as long as the server asks (bounded), then retry.
    const retryAfter = Number(res.headers.get('retry-after'));
    const waitMs = Math.min(120_000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5_000 * 2 ** (attempt - 1));
    await res.body?.cancel().catch(() => undefined);
    if (pacingEnabled) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

export async function getJson<T>(url: string, options: HttpOptions = {}): Promise<T> {
  const res = await httpGet(url, options);
  if (!res.ok) throw new Error(`GET ${new URL(url).host}${new URL(url).pathname} failed (${res.status})`);
  return await res.json() as T;
}

export async function getText(url: string, options: HttpOptions = {}): Promise<string> {
  const res = await httpGet(url, options);
  if (!res.ok) throw new Error(`GET ${new URL(url).host}${new URL(url).pathname} failed (${res.status})`);
  return res.text();
}

export function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}
