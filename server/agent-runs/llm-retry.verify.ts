import assert from 'node:assert/strict';
import { APICallError, NoOutputGeneratedError } from 'ai';
import { APICallError as ProviderApiCallError } from '@ai-sdk/provider';
import {
  classifyLlmFailure,
  isRetryableLlmFailure,
  MAX_LLM_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
  resolveRetryDelayMs,
  exceedsRetryWindow,
  maxAttemptsFor,
  MAX_RATE_LIMIT_ATTEMPTS,
  MAX_RATE_LIMIT_DELAY_MS,
  INITIAL_RATE_LIMIT_DELAY_MS,
  runServerTurnWithRetry,
} from './llm-retry.ts';
import { createRun, resetServerRunStoreForTest } from './store.ts';

function apiError(statusCode: number, body = '', headers?: Record<string, string>): APICallError {
  return new APICallError({
    message: 'call failed',
    url: 'https://example.invalid/v1/chat',
    requestBodyValues: {},
    statusCode,
    responseBody: body,
    responseHeaders: headers,
    isRetryable: false,
  });
}

// Deterministic failures are never retried.
assert.equal(classifyLlmFailure(apiError(401)).code, 'AUTH');
assert.equal(classifyLlmFailure(apiError(403)).code, 'AUTH');
assert.equal(classifyLlmFailure(apiError(400)).code, 'INVALID_REQUEST');
assert.equal(classifyLlmFailure(apiError(422, '')).code, 'INVALID_REQUEST');
assert.equal(classifyLlmFailure(apiError(402, '')).code, 'QUOTA');
assert.equal(classifyLlmFailure(apiError(200, '{"error":"insufficient_quota"}')).code, 'QUOTA');
assert.equal(classifyLlmFailure(new Error('boom')).code, 'UNKNOWN');

// Context overflow is detected from the response body, not retried.
assert.equal(
  classifyLlmFailure(apiError(400, 'This model\'s maximum context length is 65536 tokens.')).code,
  'CONTEXT_WINDOW_EXCEEDED',
);

// Transient failures are retryable.
assert.equal(classifyLlmFailure(apiError(500)).code, 'SERVER');
assert.equal(classifyLlmFailure(apiError(502)).code, 'SERVER');
assert.equal(classifyLlmFailure(apiError(429, '', { 'retry-after': '3' })).code, 'RATE_LIMIT');
assert.equal(
  classifyLlmFailure(apiError(429, '', { 'retry-after': '3' })).retryAfterMs,
  3000,
);
assert.equal(classifyLlmFailure(new TypeError('fetch failed')).code, 'TRANSPORT');
// AI SDK chunk/step timers abort with a TimeoutError DOMException — transient, retryable.
assert.equal(
  classifyLlmFailure(new DOMException('Chunk timeout of 120000ms exceeded', 'TimeoutError')).code,
  'TIMEOUT',
);
assert.equal(
  classifyLlmFailure(new DOMException('The operation was aborted.', 'AbortError')).code,
  'TIMEOUT',
);
assert.equal(classifyLlmFailure(new (class extends Error {})('x')).code, 'UNKNOWN');
// A stream that closed without a single recorded step is transient, not a
// dead end: the AI SDK reports it as NoOutputGeneratedError once the real
// provider error (if any) has already been rethrown by collectServerText.
assert.equal(
  classifyLlmFailure(new NoOutputGeneratedError({
    message: 'No output generated. Check the stream for errors.',
  })).code,
  'EMPTY_RESPONSE',
);
// Retryable set matches the classification above.
for (const code of ['RATE_LIMIT', 'TIMEOUT', 'SERVER', 'TRANSPORT', 'EMPTY_RESPONSE']) {
  assert.equal(isRetryableLlmFailure(code as never), true, code);
}
for (const code of ['AUTH', 'INVALID_REQUEST', 'QUOTA', 'CONTEXT_WINDOW_EXCEEDED', 'UNKNOWN']) {
  assert.equal(isRetryableLlmFailure(code as never), false, code);
}

// Provider packages resolve their own @ai-sdk/provider copy, so the error they
// throw is a different class object from the one `ai` re-exports. Classifying
// with `instanceof` misses it and drops every provider failure into UNKNOWN,
// where the retry ladder never touches it. Marker-based detection must hold for
// an error built from the provider copy too.
const foreignCopyError = new ProviderApiCallError({
  message: 'call failed',
  url: 'https://example.invalid/v1/chat',
  requestBodyValues: {},
  statusCode: 429,
  responseBody: '',
  responseHeaders: { 'retry-after': '2' },
  isRetryable: false,
});
assert.equal(classifyLlmFailure(foreignCopyError).code, 'RATE_LIMIT');
assert.equal(classifyLlmFailure(foreignCopyError).retryAfterMs, 2000);

// Rate-limit retries honor Retry-After within the max cap.
const rateLimited = { code: 'RATE_LIMIT' as const, message: '', retryAfterMs: 3000 };
assert.equal(resolveRetryDelayMs(rateLimited, 0), 3000);
// Retry-After up to 60 s is honoured as sent (free tiers ask for tens of
// seconds; capping at 10 s just produced another 429). Longer windows are
// not slept on at all: exceedsRetryWindow stops the run with a clear message.
assert.equal(
  resolveRetryDelayMs({ code: 'RATE_LIMIT', message: '', retryAfterMs: 60_000 }, 0),
  MAX_RATE_LIMIT_DELAY_MS,
);
assert.equal(exceedsRetryWindow({ code: 'RATE_LIMIT', message: '', retryAfterMs: 60_000 }), false);
assert.equal(exceedsRetryWindow({ code: 'RATE_LIMIT', message: '', retryAfterMs: 61_000 }), true);

// Transient backoff grows exponentially and stays within bounds.
for (let attempt = 0; attempt < MAX_LLM_ATTEMPTS; attempt += 1) {
  const delay = resolveRetryDelayMs({ code: 'SERVER', message: '' }, attempt);
  assert.ok(delay >= 0 && delay <= MAX_RETRY_DELAY_MS, `attempt ${attempt}: ${delay}`);
}

// ── Priority 4: provider codes forwarded by the /llm proxy ──
const proxied = (code: string) => JSON.stringify({ error: { message: 'friendly', code } });
// Z.ai 1113 (no balance) and 1308/1310 (period limits) are final: no retry.
for (const code of ['1113', '1308', '1309', '1310', '1316']) {
  const failure = classifyLlmFailure(apiError(429, proxied(code)));
  assert.equal(failure.code, 'QUOTA', `GLM ${code} is quota, not congestion`);
  assert.equal(isRetryableLlmFailure(failure.code), false);
}
assert.equal(classifyLlmFailure(apiError(429, proxied('insufficient_quota'))).code, 'QUOTA');
// 1302 (rate) / 1305 (overloaded) stay retryable and keep the code for the UI.
for (const code of ['1302', '1305', '1313']) {
  const failure = classifyLlmFailure(apiError(429, proxied(code)));
  assert.equal(failure.code, 'RATE_LIMIT', code);
  assert.equal(failure.providerCode, code);
}
// HTTP-date Retry-After is understood.
const dated = classifyLlmFailure(apiError(429, '', {
  'retry-after': new Date(Date.now() + 20_000).toUTCString(),
}));
assert.ok(dated.retryAfterMs !== undefined && dated.retryAfterMs > 15_000 && dated.retryAfterMs <= 20_000);

// Rate-limit ladder: slower base, more attempts, bounded.
assert.equal(maxAttemptsFor({ code: 'RATE_LIMIT', message: '' }), MAX_RATE_LIMIT_ATTEMPTS);
assert.equal(maxAttemptsFor({ code: 'SERVER', message: '' }), MAX_LLM_ATTEMPTS);
for (let attempt = 0; attempt < MAX_RATE_LIMIT_ATTEMPTS - 1; attempt += 1) {
  const delay = resolveRetryDelayMs({ code: 'RATE_LIMIT', message: '' }, attempt);
  const base = INITIAL_RATE_LIMIT_DELAY_MS * 2 ** attempt;
  assert.ok(delay >= base * 0.85 && delay <= base * 1.15, `rate-limit attempt ${attempt}: ${delay}`);
}

// The retry loop: counts calls, emits status events, stops on quota at once,
// and never sleeps on an over-long Retry-After. Delays are made instant by a
// Retry-After of 1 ms so the test stays fast.
{
  resetServerRunStoreForTest();
  const run = createRun({ projectId: 'p4-retry', sessionGeneration: 'legacy', provider: 'glm', model: 'glm-4.7-flash' });
  const signal = new AbortController().signal;
  const fastRateLimit = () => apiError(429, proxied('1305'), { 'retry-after': '0.001' });

  let calls = 0;
  const value = await runServerTurnWithRetry(run, 1, signal, async () => {
    calls += 1;
    if (calls < 4) throw fastRateLimit();
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 4, 'three 429s are absorbed by the rate-limit ladder');
  const retries = run.events.filter((event) => event.type === 'llm-retry');
  assert.equal(retries.length, 3);
  assert.deepEqual((retries[0]!.data as Record<string, unknown>).providerCode, '1305');
  assert.equal((retries[0]!.data as Record<string, unknown>).maxAttempts, MAX_RATE_LIMIT_ATTEMPTS);

  calls = 0;
  await assert.rejects(runServerTurnWithRetry(run, 2, signal, async () => {
    calls += 1;
    throw fastRateLimit();
  }));
  assert.equal(calls, MAX_RATE_LIMIT_ATTEMPTS, 'persistent 429 is bounded');

  calls = 0;
  await assert.rejects(runServerTurnWithRetry(run, 3, signal, async () => {
    calls += 1;
    throw apiError(429, proxied('1113'));
  }));
  assert.equal(calls, 1, 'quota exhaustion is never retried');

  calls = 0;
  const started = Date.now();
  await assert.rejects(runServerTurnWithRetry(run, 4, signal, async () => {
    calls += 1;
    throw apiError(429, proxied('1302'), { 'retry-after': '3600' });
  }));
  assert.equal(calls, 1, 'an hour-long cooldown fails fast instead of sleeping');
  assert.ok(Date.now() - started < 1_000);
  resetServerRunStoreForTest();
}

console.log('server llm-retry classification checks passed');
