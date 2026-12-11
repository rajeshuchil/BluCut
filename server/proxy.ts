// Shared streaming proxy for Vite dev and the Electron embedded server.
// `target()` and `headers()` are evaluated for every request, so settings saved
// through the keystore take effect immediately without exposing keys to browser JS.
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Agent as HttpAgent } from 'node:http';
import { outboundHttpAgent } from './outbound-proxy.ts';

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => unknown;

// Optional outbound proxy (Clash etc.) for providers blocked by the network.
// node:https does not read HTTPS_PROXY by itself, so we attach a CONNECT
// tunnel agent. The unified resolver (server/outbound-proxy.ts) prefers the
// user-configured PROXY_URL keystore entry and falls back to the standard
// HTTPS_PROXY/HTTP_PROXY environment variables; disabled for plain-http
// targets and when no proxy is configured.
function outboundProxyAgent(): HttpAgent | null {
  return outboundHttpAgent() ?? null;
}

const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

// Browser-only headers that must never reach upstream. Cookies are shared across
// every localhost port, so a large accumulated cookie jar on a dev machine would
// otherwise be forwarded verbatim and rejected by provider gateways (431/400).
const NEVER_FORWARD: Record<string, true> = {
  'x-openchatcut-provider': true,
  cookie: true,
};

export interface ProxyRoute {
  /** Target API prefix, evaluated per request. */
  target: (req: IncomingMessage) => string;
  /** Outbound headers, evaluated per request. */
  headers: (req: IncomingMessage) => Record<string, string>;
  /** Normalize generic relay responses so provider SDKs can parse JSON. */
  forceJsonContentType?: boolean;
  /** Replace upstream error bodies with one actionable message. */
  errorMessage?: (status: number, req: IncomingMessage, upstream: UpstreamErrorFacts) => string;
}

/**
 * The only upstream error facts that survive the body replacement: a short
 * provider error code (e.g. Z.ai `1305` overloaded vs `1113` no balance) and
 * the `Retry-After` header. Retry classification needs both; the raw body
 * stays hidden because it can carry account or debug details.
 */
export interface UpstreamErrorFacts {
  readonly code?: string;
  readonly retryAfter?: string;
}

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,48}$/;

export function upstreamErrorCode(body: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const record = parsed as Record<string, unknown>;
  const nested = record.error && typeof record.error === 'object'
    ? record.error as Record<string, unknown>
    : null;
  for (const candidate of [nested?.code, record.code]) {
    const value = typeof candidate === 'number' ? String(candidate) : candidate;
    if (typeof value === 'string' && SAFE_ERROR_CODE.test(value)) return value;
  }
  return undefined;
}

function safeRetryAfter(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // delta-seconds or an HTTP-date; anything else is dropped.
  return /^\d{1,6}(\.\d+)?$/.test(trimmed) || !Number.isNaN(Date.parse(trimmed)) ? trimmed : undefined;
}

export function proxyMiddleware(route: ProxyRoute): Middleware {
  return (req, res) => {
    let target: URL;
    try {
      target = new URL(route.target(req));
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error('unsupported proxy protocol');
      }
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'proxy target is not a valid URL' }));
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase()) && !NEVER_FORWARD[k.toLowerCase()] && v !== undefined) {
        headers[k] = v;
      }
    }
    headers.host = target.host;
    for (const [k, v] of Object.entries(route.headers(req))) if (v) headers[k] = v;

    const basePath = target.pathname.replace(/\/$/, '');
    const rawUrl = req.url ?? '/';
    const queryAt = rawUrl.indexOf('?');
    const requestPath = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
    const search = new URLSearchParams(target.search);
    if (queryAt !== -1) {
      for (const [name, value] of new URLSearchParams(rawUrl.slice(queryAt + 1))) {
        search.append(name, value);
      }
    }
    const query = search.size > 0 ? `?${search.toString()}` : '';
    const doRequest = target.protocol === 'http:' ? httpRequest : httpsRequest;
    const agent = target.protocol === 'https:' ? outboundProxyAgent() : null;
    const upstream = doRequest({
      host: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      method: req.method,
      path: basePath + requestPath + query,
      headers,
      ...(agent ? { agent } : {}),
    }, (upRes) => {
      const status = upRes.statusCode ?? 502;
      if (status >= 400 && route.errorMessage) {
        const errorMessage = route.errorMessage;
        const chunks: Buffer[] = [];
        let size = 0;
        const respond = (): void => {
          if (res.headersSent || res.writableEnded) return;
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 2000);
          console.warn(`[proxy] upstream ${status} for ${target.host}${basePath}${requestPath} · ${body}`);
          const facts: UpstreamErrorFacts = {
            // Only quota/rate-limit codes are forwarded: retry classification
            // needs them; every other error body stays fully replaced.
            code: status === 402 || status === 429 ? upstreamErrorCode(body) : undefined,
            retryAfter: safeRetryAfter(upRes.headers['retry-after']),
          };
          const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
          if (facts.retryAfter) headers['Retry-After'] = facts.retryAfter;
          res.writeHead(status, headers);
          res.end(JSON.stringify({
            error: {
              message: errorMessage(status, req, facts),
              ...(facts.code ? { code: facts.code } : {}),
            },
          }));
        };
        upRes.on('data', (chunk: Buffer) => {
          // Error bodies are small; keep at most 16 KiB for code extraction.
          if (size < 16 * 1024) { chunks.push(chunk); size += chunk.length; }
        });
        upRes.on('end', respond);
        upRes.on('error', respond);
        return;
      }
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (!HOP_BY_HOP.has(k.toLowerCase()) && v !== undefined) outHeaders[k] = v;
      }
      if (route.forceJsonContentType) {
        const ct = String(outHeaders['content-type'] ?? '');
        if (!ct.includes('application/json') && !ct.includes('text/event-stream')) {
          outHeaders['content-type'] = 'application/json';
        }
      }
      res.writeHead(status, outHeaders);
      upRes.pipe(res);
    });

    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `upstream request failed: ${err.message}` }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  };
}
