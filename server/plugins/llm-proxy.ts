import type { IncomingMessage } from 'node:http';
import type { Plugin } from 'vite';
import { getKey, type KeyName } from '../keystore.ts';
import {
  requireLlmProvider,
  llmProviderPreset,
  protocolForProvider,
  type LlmProvider,
} from '../../shared/llm-providers.ts';
import { resolveLlmProviderConfig } from '../llm-config.ts';
import { xaiOauthAccessToken } from '../xai-oauth-session.ts';
import { proxyMiddleware, type UpstreamErrorFacts } from '../proxy.ts';
import { TaskLimiter } from '../task-limiter.ts';
import { isQuotaErrorCode } from '../llm-error-codes.ts';

function keyReader(name: string): string {
  return getKey(name as KeyName);
}

export function llmProviderForRequest(req?: IncomingMessage): LlmProvider {
  const requested = req?.headers['x-openchatcut-provider'];
  return requireLlmProvider(requested === undefined ? getKey('LLM_PROVIDER') : requested);
}

export function llmTarget(req?: IncomingMessage): string {
  return resolveLlmProviderConfig(llmProviderForRequest(req), keyReader).baseUrl;
}

export function llmHeaders(req?: IncomingMessage): Record<string, string> {
  const config = resolveLlmProviderConfig(llmProviderForRequest(req), keyReader);
  if (config.provider === 'xai-oauth') {
    // OAuth requests only trust the active in-memory session. API-key accounts
    // use the separate xai provider and LLM_XAI_API_KEY slot.
    const token = xaiOauthAccessToken();
    return token ? { authorization: `Bearer ${token}` } : {};
  }
  if (!config.apiKey) return {};
  const protocol = protocolForProvider(config.provider);
  if (protocol === 'anthropic') return { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' };
  if (protocol === 'google') return { 'x-goog-api-key': config.apiKey };
  return { authorization: `Bearer ${config.apiKey}` };
}

/** Human-readable meaning of the Z.ai / Zhipu codes users actually hit. */
const GLM_CODE_TEXT: Record<string, string> = {
  '1113': 'insufficient balance or no resource package',
  '1302': 'request rate limit reached for this account',
  '1305': 'the service is temporarily overloaded (free-tier congestion)',
  '1308': 'usage limit reached; it resets at the provider\'s next flush time',
  '1309': 'the coding-plan package has expired',
  '1310': 'weekly/monthly limit exhausted',
  '1311': 'the current plan does not include this model',
  '1313': 'request frequency limited by the fair-usage policy',
};

export function llmErrorMessage(
  status: number,
  req?: IncomingMessage,
  upstream: UpstreamErrorFacts = {},
): string {
  const provider = llmProviderForRequest(req);
  const label = llmProviderPreset(provider).label;
  if ((status === 402 || status === 429) && upstream.code) {
    const detail = GLM_CODE_TEXT[upstream.code];
    const wait = upstream.retryAfter ? ` Provider asked to wait ${upstream.retryAfter}s.` : '';
    if (status === 402 || isQuotaErrorCode(upstream.code)) {
      return `${label} quota exhausted (HTTP ${status}, code ${upstream.code}${detail ? `: ${detail}` : ''}). `
        + 'Not retrying. Check the account balance/plan or choose another model.';
    }
    return `${label} rate limited (HTTP ${status}, code ${upstream.code}${detail ? `: ${detail}` : ''}).${wait} `
      + 'Completed edits are kept; retry the run later.';
  }
  if (provider === 'xai-oauth' && (status === 401 || status === 403)) {
    return status === 403
      ? 'xAI 拒绝了订阅会话的 API 访问（当前订阅档位可能未开放）。可升级订阅，或改在“设置 → Agent 模型 → xAI Grok”页配置 API Key 使用。'
      : 'xAI 订阅会话已失效。请在终端运行 grok login 重新登录，然后在“设置 → Agent 模型 → xAI Grok (订阅登录)”页点击导入。';
  }
  if (status === 401 || status === 403) {
    return `${label} 认证失败。请在“设置 → Agent 模型”中检查 API Key。`;
  }
  if (status === 402 || status === 429) {
    return `${label} 额度不足或请求过于频繁。请检查账户额度，稍后重试。`;
  }
  if (status === 404) {
    return `${label} 的接口或模型不存在。请检查 Base URL 和模型名称。`;
  }
  if (status >= 500) {
    return `${label} 服务暂时不可用（HTTP ${status}）。请稍后重试或切换模型。`;
  }
  return `${label} 请求失败（HTTP ${status}）。请检查“设置 → Agent 模型”中的连接配置。`;
}

/**
 * Per-provider in-flight request limits. A free Z.ai GLM account allows one
 * concurrent request, so GLM defaults to 1; every other provider is unlimited
 * unless OPENCHATCUT_LLM_CONCURRENCY_<PROVIDER> (e.g. _GLM=2, _ANTHROPIC=4)
 * says otherwise. Providers never share a limiter.
 */
const DEFAULT_PROVIDER_CONCURRENCY: Partial<Record<LlmProvider, number>> = { glm: 1 };
export const LLM_PERMIT_WAIT_MS = 120_000;
const providerLimiters = new Map<string, TaskLimiter | null>();

export function llmProviderConcurrency(
  provider: LlmProvider,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = env[`OPENCHATCUT_LLM_CONCURRENCY_${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`];
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10);
  if (Number.isInteger(parsed)) return parsed >= 1 ? parsed : null;
  return DEFAULT_PROVIDER_CONCURRENCY[provider] ?? null;
}

export function llmProviderLimiter(provider: LlmProvider): TaskLimiter | null {
  if (!providerLimiters.has(provider)) {
    const limit = llmProviderConcurrency(provider);
    providerLimiters.set(provider, limit === null ? null : new TaskLimiter(limit));
  }
  return providerLimiters.get(provider) ?? null;
}

export function resetLlmProviderLimitersForTest(): void {
  providerLimiters.clear();
}

type Next = () => void;

/**
 * Hold one provider permit for the whole upstream exchange (streams included)
 * and release it when the response finishes or the client goes away. A request
 * that cannot get a permit in time is answered locally with 429 + Retry-After,
 * so the agent's bounded retry handles it instead of the provider.
 */
export function llmConcurrencyGate(
  req: IncomingMessage,
  res: import('node:http').ServerResponse,
  next: Next,
  waitMs = LLM_PERMIT_WAIT_MS,
): void {
  let provider: LlmProvider;
  try { provider = llmProviderForRequest(req); } catch { next(); return; }
  const limiter = llmProviderLimiter(provider);
  if (!limiter) { next(); return; }
  let settled = false;
  let release: (() => void) | null = null;
  const done = (): void => {
    settled = true;
    clearTimeout(timer);
    release?.();
    release = null;
  };
  const timer = setTimeout(() => {
    if (release || settled) return;
    settled = true;
    req.resume();
    if (!res.headersSent) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: {
        message: `${llmProviderPreset(provider).label}: waited ${Math.round(waitMs / 1000)}s for a free request slot (local concurrency limit).`,
        code: 'local_concurrency_wait',
      } }));
    }
  }, waitMs);
  res.once('close', done);
  res.once('finish', done);
  void limiter.acquire().then((permit) => {
    if (settled) { permit(); return; }
    release = permit;
    next();
  });
}

/** One dynamic proxy implementation shared by Vite dev and Electron production. */
export function llmProxyPlugin(): Plugin {
  return {
    name: 'openchatcut-llm-proxy',
    configureServer(server) {
      server.middlewares.use('/llm', (req, res, next) => {
        try {
          llmProviderForRequest(req);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unsupported LLM provider' } }));
          return;
        }
        next();
      });
      server.middlewares.use('/llm', (req, res, next) => llmConcurrencyGate(req, res, next));
      server.middlewares.use('/llm', proxyMiddleware({
        target: llmTarget,
        headers: llmHeaders,
        forceJsonContentType: true,
        errorMessage: llmErrorMessage,
      }));
    },
  };
}
