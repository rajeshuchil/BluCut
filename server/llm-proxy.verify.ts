import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createMiniConnect } from '../desktop/mini-connect.ts';
import {
  expandLlmProviderPatch,
  llmOperationPath,
  resolveLlmBaseUrl,
} from './llm-config.ts';
import { proxyMiddleware } from './proxy.ts';
import { llmProxyPlugin, llmProviderForRequest } from './plugins/llm-proxy.ts';
import { LLM_PROVIDER_PRESETS, normalizeLlmProvider } from '../shared/llm-providers.ts';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

assert.equal(resolveLlmBaseUrl('anthropic', ''), 'https://api.anthropic.com/v1');
assert.equal(resolveLlmBaseUrl('kimi', ''), 'https://api.moonshot.ai/v1');
assert.equal(resolveLlmBaseUrl('qwen', ''), 'https://dashscope-us.aliyuncs.com/compatible-mode/v1');
assert.equal(resolveLlmBaseUrl('glm', ''), 'https://open.bigmodel.cn/api/paas/v4');
assert.equal(resolveLlmBaseUrl('deepseek', ''), 'https://api.deepseek.com');
assert.equal(resolveLlmBaseUrl('minimax', ''), 'https://api.minimaxi.com/v1');
assert.equal(resolveLlmBaseUrl('orcarouter', ''), 'https://api.orcarouter.ai/v1');
assert.equal(resolveLlmBaseUrl('requesty', ''), 'https://router.requesty.ai/v1');
assert.equal(resolveLlmBaseUrl('requesty', 'https://router.eu.requesty.ai/v1'), 'https://router.eu.requesty.ai/v1');
assert.equal(resolveLlmBaseUrl('cheaperinference', ''), 'https://api.cheaperinference.com/v1');
assert.equal(resolveLlmBaseUrl('runcrate', ''), 'https://api.runcrate.ai/v1');
assert.equal(resolveLlmBaseUrl('gemini', ''), 'https://generativelanguage.googleapis.com/v1beta');
assert.equal(resolveLlmBaseUrl('openai', 'https://api.openai.com', ''), 'https://api.openai.com/v1');
assert.equal(resolveLlmBaseUrl('anthropic', 'https://relay.test/api', ''), 'https://relay.test/api/v1');
assert.equal(llmOperationPath('kimi'), '/chat/completions');
assert.equal(llmOperationPath('orcarouter'), '/chat/completions');
assert.equal(llmOperationPath('requesty'), '/chat/completions');
assert.equal(llmOperationPath('cheaperinference'), '/chat/completions');
assert.equal(llmOperationPath('runcrate'), '/chat/completions');

// ── llmHeaders: Inject upstream authentication according to the protocol (google=x-goog-api-key;anthropic=x-api-key; the rest Bearer) ──
{
  const { KEY_NAMES, seedKeystore } = await import('./keystore.ts');
  const { llmErrorMessage, llmHeaders } = await import('./plugins/llm-proxy.ts');
  seedKeystore({
    ...Object.fromEntries(KEY_NAMES.map((name) => [name, ''])),
    LLM_PROVIDER: 'anthropic',
    LLM_GEMINI_API_KEY: 'gk-1',
    LLM_MINIMAX_API_KEY: 'mk-1',
    LLM_ORCAROUTER_API_KEY: 'ork-1',
    LLM_REQUESTY_API_KEY: 'rqsty-1',
    LLM_CHEAPERINFERENCE_API_KEY: 'ci_live_1',
    LLM_RUNCRATE_API_KEY: 'rc-1',
    LLM_XAI_OAUTH_API_KEY: 'stale-oauth-token',
    LLM_API_KEY: 'ak-1',
  } as Record<string, string>);
  const reqFor = (provider: string) => ({ headers: { 'x-openchatcut-provider': provider } } as never);
  assert.throws(() => llmProviderForRequest(reqFor('retired-provider')), /Unsupported LLM provider/);
  for (const preset of LLM_PROVIDER_PRESETS) {
    assert.equal(llmProviderForRequest(reqFor(` ${preset.id.toUpperCase()} `)), preset.id);
  }
  assert.equal(llmProviderForRequest(), 'anthropic');
  assert.equal(llmProviderForRequest(reqFor('')), 'anthropic');
  assert.equal(normalizeLlmProvider('retired-provider'), 'anthropic', 'settings fallback stays compatible');
  assert.deepEqual(llmHeaders(reqFor('gemini')), { 'x-goog-api-key': 'gk-1' }, 'gemini 原生协议注入 x-goog-api-key');
  assert.deepEqual(llmHeaders(reqFor('minimax')), { authorization: 'Bearer mk-1' }, 'openai-compatible 厂商 Bearer');
  assert.deepEqual(llmHeaders(reqFor('orcarouter')), { authorization: 'Bearer ork-1' },
    'OrcaRouter 使用独立厂商 Key 和 OpenAI-compatible Bearer');
  assert.deepEqual(llmHeaders(reqFor('requesty')), { authorization: 'Bearer rqsty-1' },
    'Requesty uses its own provider key as an OpenAI-compatible Bearer');
  assert.deepEqual(llmHeaders(reqFor('cheaperinference')), { authorization: 'Bearer ci_live_1' },
    'Cheaper Inference uses its own provider key as an OpenAI-compatible Bearer');
  assert.deepEqual(llmHeaders(reqFor('runcrate')), { authorization: 'Bearer rc-1' },
    'Runcrate uses its own provider key as an OpenAI-compatible Bearer');
  assert.deepEqual(llmHeaders(reqFor('anthropic')), { 'x-api-key': 'ak-1', 'anthropic-version': '2023-06-01' }, 'anthropic x-api-key(经遗留迁移)');
  assert.deepEqual(llmHeaders(reqFor('xai-oauth')), {}, 'xAI OAuth 不回退到可能失效的持久化 token');
  assert.match(llmErrorMessage(401, reqFor('gemini')), /Gemini.*设置.*API Key/, '认证错误给设置入口');
  assert.match(llmErrorMessage(429, reqFor('openai')), /额度不足.*稍后重试/, '限流错误给额度提示');
}

const switched = expandLlmProviderPatch(new Map([['LLM_PROVIDER', 'openai']]), 'anthropic');
assert.deepEqual(Object.fromEntries(switched), {
  LLM_PROVIDER: 'openai',
  LLM_MODEL: '',
  LLM_BASE_URL: '',
});
const explicit = expandLlmProviderPatch(new Map([
  ['LLM_PROVIDER', 'openai'],
  ['LLM_MODEL', 'gpt-custom'],
  ['LLM_BASE_URL', 'https://relay.test/v2'],
]), 'anthropic');
assert.equal(explicit.get('LLM_MODEL'), 'gpt-custom');
assert.equal(explicit.get('LLM_BASE_URL'), 'https://relay.test/v2');

const seen: Array<{ url: string; authorization?: string; provider?: string; body: string; cookie?: string }> = [];
const upstream = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  seen.push({
    url: req.url ?? '',
    authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
    provider: typeof req.headers['x-openchatcut-provider'] === 'string'
      ? req.headers['x-openchatcut-provider']
      : undefined,
    cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
    body: Buffer.concat(chunks).toString('utf8'),
  });
  if (req.url?.includes('/glm-busy')) {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
    res.end('{"error":{"code":"1305","message":"overloaded","secret_debug":"hidden"}}');
    return;
  }
  if (req.url?.includes('/unauthorized')) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":{"type":"vendor_auth_error","secret_debug":"raw body must stay hidden"}}');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('{"ok":true}');
});
const upstreamPort = await listen(upstream);

let target = `http://127.0.0.1:${upstreamPort}/v1beta/openai?api-version=preview`;
const app = createMiniConnect((error) => { throw error; });
app.use('/llm', proxyMiddleware({
  target: () => target,
  headers: () => ({ authorization: 'Bearer server-secret' }),
  forceJsonContentType: true,
  errorMessage: (status) => `Friendly provider error (${status}). Check Agent settings.`,
}));
const proxy = createServer(app.handle);
const proxyPort = await listen(proxy);
const providerApp = createMiniConnect((error) => { throw error; });
const configureProvider = llmProxyPlugin().configureServer;
assert.equal(typeof configureProvider, 'function');
if (typeof configureProvider === 'function') {
  await configureProvider.call({} as never, { middlewares: providerApp } as never);
}
const providerProxy = createServer(providerApp.handle);
const providerProxyPort = await listen(providerProxy);

try {
  const { seedKeystore } = await import('./keystore.ts');
  seedKeystore({ LLM_ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1` });
  const unsupported = await fetch(`http://127.0.0.1:${providerProxyPort}/llm/messages`, {
    method: 'POST',
    headers: { 'x-openchatcut-provider': 'retired-provider' },
    body: '{}',
  });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(await unsupported.json(), { error: { message: 'Unsupported LLM provider' } });
  assert.equal(seen.length, 0, 'unsupported provider must not reach the configured fallback upstream');
  const first = await fetch(`http://127.0.0.1:${proxyPort}/llm/chat/completions?stream=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openchatcut-provider': 'kimi' },
    body: '{"model":"compatible"}',
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'application/json');
  assert.deepEqual(await first.json(), { ok: true });

  target = `http://127.0.0.1:${upstreamPort}/v1`;
  await fetch(`http://127.0.0.1:${proxyPort}/llm/responses`, {
    method: 'POST',
    body: '{"model":"openai"}',
  });

  // Browser cookies (shared across every localhost port) must never reach upstream.
  await fetch(`http://127.0.0.1:${proxyPort}/llm/responses`, {
    method: 'POST',
    headers: { 'x-openchatcut-provider': 'kimi', cookie: 'session=must-not-leak' },
    body: '{"model":"openai"}',
  });

  assert.deepEqual(seen, [
    {
      url: '/v1beta/openai/chat/completions?api-version=preview&stream=true',
      authorization: 'Bearer server-secret',
      provider: undefined,
      cookie: undefined,
      body: '{"model":"compatible"}',
    },
    {
      url: '/v1/responses',
      authorization: 'Bearer server-secret',
      provider: undefined,
      cookie: undefined,
      body: '{"model":"openai"}',
    },
    {
      url: '/v1/responses',
      authorization: 'Bearer server-secret',
      provider: undefined,
      cookie: undefined,
      body: '{"model":"openai"}',
    },
  ]);

  const denied = await fetch(`http://127.0.0.1:${proxyPort}/llm/unauthorized`);
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), {
    error: { message: 'Friendly provider error (401). Check Agent settings.' },
  }, 'raw provider JSON is replaced with one actionable message');

  // Priority 4: the retry layer needs the provider code and Retry-After, but
  // the rest of the raw body (debug/account details) stays hidden.
  const busy = await fetch(`http://127.0.0.1:${proxyPort}/llm/glm-busy`);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('retry-after'), '7', 'Retry-After survives the body replacement');
  const busyBody = await busy.json() as { error: { message: string; code?: string } };
  assert.equal(busyBody.error.code, '1305');
  assert.equal(JSON.stringify(busyBody).includes('secret_debug'), false);
} finally {
  await close(providerProxy);
  await close(proxy);
  await close(upstream);
}

// ── Priority 4: provider-specific concurrency gate ──
{
  const {
    llmConcurrencyGate,
    llmErrorMessage,
    llmProviderConcurrency,
    resetLlmProviderLimitersForTest,
  } = await import('./plugins/llm-proxy.ts');
  const { upstreamErrorCode } = await import('./proxy.ts');
  assert.equal(llmProviderConcurrency('glm', {}), 1, 'free Z.ai GLM allows one in-flight request');
  assert.equal(llmProviderConcurrency('anthropic', {}), null, 'other providers are not serialised');
  assert.equal(llmProviderConcurrency('glm', { OPENCHATCUT_LLM_CONCURRENCY_GLM: '3' }), 3);
  assert.equal(llmProviderConcurrency('anthropic', { OPENCHATCUT_LLM_CONCURRENCY_ANTHROPIC: '2' }), 2);
  assert.equal(llmProviderConcurrency('glm', { OPENCHATCUT_LLM_CONCURRENCY_GLM: '0' }), null, '0 disables the limit');
  assert.equal(upstreamErrorCode('{"error":{"code":1113}}'), '1113');
  assert.equal(upstreamErrorCode('{"error":{"code":"<script>"}}'), undefined, 'only short safe codes pass');
  const glmReq = { headers: { 'x-openchatcut-provider': 'glm' } } as never;
  assert.match(llmErrorMessage(429, glmReq, { code: '1113' }), /quota exhausted.*1113.*Not retrying/);
  assert.match(llmErrorMessage(429, glmReq, { code: '1305', retryAfter: '7' }), /rate limited.*1305.*wait 7s/);

  resetLlmProviderLimitersForTest();
  const { EventEmitter } = await import('node:events');
  const fakeExchange = (provider: string) => {
    const res = Object.assign(new EventEmitter(), { headersSent: false, status: 0, body: '' }) as InstanceType<typeof EventEmitter> & {
      headersSent: boolean; status: number; body: string;
      writeHead: (status: number) => unknown; end: (body?: string) => void;
    };
    res.writeHead = (status: number) => { res.status = status; res.headersSent = true; return res; };
    res.end = (body?: string) => { res.body = body ?? ''; res.emit('finish'); };
    const req = Object.assign(new EventEmitter(), {
      headers: { 'x-openchatcut-provider': provider },
      resume() {},
    });
    return { req, res };
  };
  const order: string[] = [];
  const a = fakeExchange('glm');
  const b = fakeExchange('glm');
  const c = fakeExchange('anthropic');
  llmConcurrencyGate(a.req as never, a.res as never, () => order.push('glm-1'));
  llmConcurrencyGate(b.req as never, b.res as never, () => order.push('glm-2'));
  llmConcurrencyGate(c.req as never, c.res as never, () => order.push('anthropic-1'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...order].sort(), ['anthropic-1', 'glm-1'], 'second GLM request waits; Anthropic does not');
  a.res.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(order.at(-1), 'glm-2', 'GLM slot is handed over when the first exchange closes');
  b.res.emit('finish');
  b.res.emit('close'); // double release must not free two slots

  // A client that disconnects while queued never takes the slot.
  const holder = fakeExchange('glm');
  const quitter = fakeExchange('glm');
  const after = fakeExchange('glm');
  llmConcurrencyGate(holder.req as never, holder.res as never, () => order.push('holder'));
  llmConcurrencyGate(quitter.req as never, quitter.res as never, () => order.push('quitter'));
  llmConcurrencyGate(after.req as never, after.res as never, () => order.push('after'));
  await new Promise((resolve) => setImmediate(resolve));
  quitter.res.emit('close');
  holder.res.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(order.includes('quitter'), false);
  assert.equal(order.at(-1), 'after');
  after.res.emit('close');

  // Waiting too long for a slot answers 429 + Retry-After locally.
  const blocker = fakeExchange('glm');
  const late = fakeExchange('glm');
  llmConcurrencyGate(blocker.req as never, blocker.res as never, () => undefined);
  llmConcurrencyGate(late.req as never, late.res as never, () => order.push('late'), 20);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(late.res.status, 429);
  assert.match(late.res.body, /local_concurrency_wait/);
  blocker.res.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(order.includes('late'), false, 'a timed-out request never runs later');
  resetLlmProviderLimitersForTest();
}

console.log('llm proxy checks passed');
