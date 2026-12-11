// Openverse: keyless discovery only. Its licence fields are a claim copied from
// the original site, so every candidate is verified at its source afterwards.
// Anonymous limits observed in response headers: 100 requests/minute and
// 1000/day; a 1.2 s gap keeps a run far below both.
import { getJson, type HttpOptions } from './http.ts';

export interface DiscoveryCandidate {
  readonly provider: 'freesound' | 'wikimedia-commons';
  readonly sourceId: string;
  readonly title: string;
  readonly creator: string;
  readonly sourceUrl: string;
  readonly downloadUrl: string;
  readonly claimedLicence: string;
  readonly tags: readonly string[];
  readonly durationSeconds?: number;
  readonly fileType?: string;
  readonly description?: string;
}

interface OpenverseResult {
  id: string;
  title?: string;
  creator?: string;
  license?: string;
  license_version?: string;
  provider?: string;
  source?: string;
  foreign_landing_url?: string;
  url?: string;
  duration?: number | null;
  filetype?: string | null;
  tags?: Array<{ name?: string }> | null;
}

export const OPENVERSE_API = 'https://api.openverse.org/v1';

/** Only the licences policy can approve are requested; others never come back. */
export function openverseAudioUrl(query: string, pageSize: number): string {
  const params = new URLSearchParams({
    q: query,
    license: 'cc0,by',
    source: 'freesound',
    page_size: String(Math.min(20, Math.max(1, pageSize))),
    mature: 'false',
  });
  return `${OPENVERSE_API}/audio/?${params.toString()}`;
}

export async function discoverFreesoundAudio(
  query: string,
  pageSize: number,
  options: HttpOptions = {},
): Promise<DiscoveryCandidate[]> {
  const body = await getJson<{ results?: OpenverseResult[] }>(openverseAudioUrl(query, pageSize), { minGapMs: 1200, ...options });
  return (body.results ?? []).flatMap((result): DiscoveryCandidate[] => {
    if (result.source !== 'freesound' || !result.foreign_landing_url || !result.url) return [];
    return [{
      provider: 'freesound',
      sourceId: String(/\/sounds\/(\d+)/.exec(result.foreign_landing_url)?.[1] ?? result.id),
      title: (result.title ?? '').trim() || 'Untitled sound',
      creator: (result.creator ?? '').trim(),
      sourceUrl: result.foreign_landing_url,
      downloadUrl: result.url,
      claimedLicence: `${result.license ?? '?'} ${result.license_version ?? ''}`.trim(),
      tags: (result.tags ?? []).map((tag) => (tag.name ?? '').toLowerCase()).filter(Boolean).slice(0, 25),
      ...(typeof result.duration === 'number' ? { durationSeconds: result.duration / 1000 } : {}),
      ...(result.filetype ? { fileType: result.filetype } : {}),
    }];
  });
}
