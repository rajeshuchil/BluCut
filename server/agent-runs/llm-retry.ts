import { APICallError, NoOutputGeneratedError } from 'ai';
import { pushRunEvent, type ServerRun } from './store';
import { isQuotaErrorCode, proxiedErrorCode } from '../llm-error-codes';

/**
 * Provider-neutral failure classification for server-run LLM turns.
 *
 * Only transient failures are retried. Deterministic failures (bad key, bad
 * request, exhausted quota, context overflow) are never retried: a retry
 * cannot fix them and only burns quota or delays the user.
 */
export type LlmFailureCode =
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'SERVER'
  | 'TRANSPORT'
  | 'EMPTY_RESPONSE'
  | 'AUTH'
  | 'INVALID_REQUEST'
  | 'QUOTA'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'UNKNOWN';

export interface LlmFailure {
  readonly code: LlmFailureCode;
  readonly message: string;
  readonly retryAfterMs?: number;
  /** Provider business code forwarded by the /llm proxy (e.g. Z.ai 1305). */
  readonly providerCode?: string;
}

const RETRYABLE_CODES: ReadonlySet<LlmFailureCode> = new Set([
  'RATE_LIMIT',
  'TIMEOUT',
  'SERVER',
  'TRANSPORT',
  'EMPTY_RESPONSE',
]);

const QUOTA_BODY_PATTERN = /insufficient_quota|quota exceeded|balance.*(not enough|insufficient)/i;
const CONTEXT_BODY_PATTERN = /maximum context length|context length|tokens.*exceed/i;

export const MAX_LLM_ATTEMPTS = 3; // 1 initial call + 2 retries
export const INITIAL_RETRY_DELAY_MS = 500;
export const MAX_RETRY_DELAY_MS = 10_000;
/**
 * Rate limits get a slower, slightly longer ladder: free tiers (Z.ai GLM
 * Flash) answer 429 for congestion that clears in seconds, not in the
 * 0.5 s / 1 s the transient ladder used to wait (measured on 2026-12-11: 12
 * retries in one run, all within ~1 s, then failure). 1 call + 4 retries,
 * waiting ~2, 4, 8, 16 s (≈30 s total) unless the provider sends Retry-After.
 */
export const MAX_RATE_LIMIT_ATTEMPTS = 5;
export const INITIAL_RATE_LIMIT_DELAY_MS = 2_000;
/** Longest Retry-After honoured; a longer one fails fast with a clear message. */
export const MAX_RATE_LIMIT_DELAY_MS = 60_000;
const RETRY_JITTER = 0.15;

export function classifyLlmFailure(error: unknown): LlmFailure {
  // `isInstance`, never `instanceof`: provider packages carry their own copy of
  // @ai-sdk/provider, so the error class they throw is not the one `ai`
  // re-exports. `instanceof` silently misses every provider failure and drops
  // it into UNKNOWN, which is never retried.
  if (APICallError.isInstance(error)) {
    const { statusCode, responseBody } = error;
    const body = typeof responseBody === 'string' ? responseBody : '';
    if (statusCode === 401 || statusCode === 403) {
      return { code: 'AUTH', message: error.message };
    }
    const providerCode = proxiedErrorCode(body);
    if (statusCode === 429) {
      if (isQuotaErrorCode(providerCode) || QUOTA_BODY_PATTERN.test(body)) {
        return { code: 'QUOTA', message: error.message, providerCode };
      }
      return {
        code: 'RATE_LIMIT',
        message: error.message,
        retryAfterMs: parseRetryAfter(error.responseHeaders),
        ...(providerCode ? { providerCode } : {}),
      };
    }
    if (statusCode === 400 || statusCode === 404 || statusCode === 413 || statusCode === 422) {
      return {
        code: CONTEXT_BODY_PATTERN.test(body) ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST',
        message: error.message,
      };
    }
    if (statusCode === 402 || QUOTA_BODY_PATTERN.test(body)) {
      return { code: 'QUOTA', message: error.message };
    }
    if (statusCode !== undefined && statusCode >= 500) {
      return { code: 'SERVER', message: error.message };
    }
    return { code: 'TRANSPORT', message: error.message };
  }
  if (NoOutputGeneratedError.isInstance(error)) {
    // The provider closed the stream without recording a single step and
    // without an error chunk to explain it. Nothing in the request is wrong,
    // so one more attempt beats failing the turn on a message the user cannot
    // act on.
    return { code: 'EMPTY_RESPONSE', message: safeMessage(error) };
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') {
    // The caller checks its own abort signal first; reaching this branch
    // means the attempt timed out or was aborted mid-flight by the SDK.
    // The AI SDK chunk/step timers abort with a TimeoutError DOMException,
    // which is transient and retryable exactly like an AbortError.
    return { code: 'TIMEOUT', message: safeMessage(error) };
  }
  if (error instanceof Error && (name === 'TypeError' || name === 'FetchError')) {
    return { code: 'TRANSPORT', message: error.message };
  }
  return { code: 'UNKNOWN', message: safeMessage(error) };
}

export function isRetryableLlmFailure(code: LlmFailureCode): boolean {
  return RETRYABLE_CODES.has(code);
}

/** Total calls (first + retries) allowed for one failure class. */
export function maxAttemptsFor(failure: LlmFailure): number {
  return failure.code === 'RATE_LIMIT' ? MAX_RATE_LIMIT_ATTEMPTS : MAX_LLM_ATTEMPTS;
}

/** A Retry-After beyond the honoured window is a long cooldown: stop, don't sleep. */
export function exceedsRetryWindow(failure: LlmFailure): boolean {
  return failure.code === 'RATE_LIMIT'
    && failure.retryAfterMs !== undefined
    && failure.retryAfterMs > MAX_RATE_LIMIT_DELAY_MS;
}

export function resolveRetryDelayMs(
  failure: LlmFailure,
  attempt: number,
): number {
  const retryAfterMs = failure.retryAfterMs;
  if (failure.code === 'RATE_LIMIT'
    && retryAfterMs !== undefined
    && Number.isFinite(retryAfterMs)
    && retryAfterMs > 0) {
    return Math.min(retryAfterMs, MAX_RATE_LIMIT_DELAY_MS);
  }
  const base = failure.code === 'RATE_LIMIT'
    ? Math.min(INITIAL_RATE_LIMIT_DELAY_MS * 2 ** attempt, MAX_RATE_LIMIT_DELAY_MS)
    : Math.min(INITIAL_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
  const jitter = base * RETRY_JITTER * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

export async function delayAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs one server LLM turn with bounded transient retries. Returns the turn
 * outcome, or rethrows the original error when the failure is deterministic,
 * the retry budget is exhausted, or the run was aborted.
 */
export async function runServerTurnWithRetry<T>(
  run: ServerRun,
  requestIndex: number,
  signal: AbortSignal,
  attempt: () => Promise<T>,
): Promise<T> {
  for (let call = 0; ; call += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (signal.aborted) throw error;
      const failure = classifyLlmFailure(error);
      const maxAttempts = maxAttemptsFor(failure);
      if (!isRetryableLlmFailure(failure.code)
        || call >= maxAttempts - 1
        || exceedsRetryWindow(failure)) {
        throw error;
      }
      const delayMs = resolveRetryDelayMs(failure, call);
      pushRunEvent(run, 'llm-retry', {
        requestIndex,
        attempt: call + 1,
        maxAttempts,
        code: failure.code,
        ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
        delayMs,
      });
      if (!(await delayAbortable(delayMs, signal))) throw error;
      pushRunEvent(run, 'llm-retry-start', { requestIndex, attempt: call + 1 });
    }
  }
}

function parseRetryAfter(headers: Record<string, string> | undefined): number | undefined {
  const raw = headers?.['retry-after'];
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return undefined;
  const ms = date - Date.now();
  return ms > 0 ? ms : undefined;
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
