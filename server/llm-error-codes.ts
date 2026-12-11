/**
 * Provider business codes that ride on HTTP 429 but mean "quota or plan
 * exhausted", not "slow down". Retrying them never succeeds, so the agent
 * stops at once with a clear message. Source for the Z.ai / Zhipu GLM codes:
 * https://docs.z.ai/api-reference/api-code (checked 2026-12-11). Transient GLM
 * codes (1302 rate limit, 1305 overloaded, 1313 fair-use throttling) are not
 * listed here and stay retryable.
 */
export const GLM_QUOTA_CODES: ReadonlySet<string> = new Set([
  '1113', '1308', '1309', '1310', '1311', '1314', '1315',
  '1316', '1317', '1318', '1319', '1320', '1321',
]);

const QUOTA_CODE_PATTERN = /^(insufficient_quota|quota_exceeded|billing_hard_limit_reached)$/i;

export function isQuotaErrorCode(code: string | undefined): boolean {
  return code !== undefined && (GLM_QUOTA_CODES.has(code) || QUOTA_CODE_PATTERN.test(code));
}

/** The `error.code` the /llm proxy forwards in its replacement JSON body. */
export function proxiedErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    const code = parsed?.error?.code;
    return typeof code === 'string' ? code : typeof code === 'number' ? String(code) : undefined;
  } catch {
    return undefined;
  }
}
