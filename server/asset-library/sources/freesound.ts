// Freesound: licence verification at the source, and the strict API filter.
//
// Keyless: a sound's public page states its licence in one link ("Go to the
// full license text"). That link is read and classified; a claim from a
// discovery index (Openverse) is only accepted when the page agrees.
// Keyed (FREESOUND_API_KEY): the search filter restricts results to CC0 and
// CC BY on the API side, and each result's returned `license` URL is still
// classified, because a filter is not a guarantee.
import { classifyCreativeCommonsUrl, type LicenceClassification } from '../../../shared/asset-library/licence-policy.ts';
import { getText, type HttpOptions } from './http.ts';

/** API-side licence filter: CC0 or CC BY only (the exact Freesound field values). */
export const FREESOUND_LICENCE_FILTER = '(license:"Creative Commons 0" OR license:"Attribution")';

export function freesoundFilter(extra?: string): string {
  return extra ? `${FREESOUND_LICENCE_FILTER} ${extra}` : FREESOUND_LICENCE_FILTER;
}

export interface FreesoundSoundRef {
  readonly username: string;
  readonly soundId: string;
  readonly pageUrl: string;
}

export function parseFreesoundPage(url: string): FreesoundSoundRef | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'freesound.org' && parsed.hostname !== 'www.freesound.org') return null;
    const match = /^\/people\/([^/]+)\/sounds\/(\d+)\/?$/.exec(parsed.pathname);
    if (!match) return null;
    return {
      username: decodeURIComponent(match[1]!),
      soundId: match[2]!,
      pageUrl: `https://freesound.org/people/${match[1]}/sounds/${match[2]}/`,
    };
  } catch {
    return null;
  }
}

/** The licence link of a Freesound sound page, or null when it is not exactly one. */
export function licenceLinkFromPage(html: string): string | null {
  const anchors = [...html.matchAll(/<a\b[^>]*title="Go to the full license text"[^>]*>/gi)];
  const hrefs = new Set(anchors.map((anchor) => /href="([^"]+)"/i.exec(anchor[0])?.[1]).filter(Boolean) as string[]);
  return hrefs.size === 1 ? [...hrefs][0]! : null;
}

export interface FreesoundVerification {
  readonly classification: LicenceClassification;
  readonly ref: FreesoundSoundRef;
  readonly licenceUrl: string | null;
}

export async function verifyFreesoundSound(pageUrl: string, options: HttpOptions = {}): Promise<FreesoundVerification | { error: string }> {
  const ref = parseFreesoundPage(pageUrl);
  if (!ref) return { error: 'not a Freesound sound page URL' };
  const html = await getText(ref.pageUrl, { minGapMs: 1500, ...options });
  const licenceUrl = licenceLinkFromPage(html);
  if (!licenceUrl) {
    return {
      ref, licenceUrl: null,
      classification: { status: 'rejected', reason: 'the sound page does not state exactly one licence', detected: 'none' },
    };
  }
  return { ref, licenceUrl, classification: classifyCreativeCommonsUrl(licenceUrl) };
}
