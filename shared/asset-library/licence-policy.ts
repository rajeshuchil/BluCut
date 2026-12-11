// Licence policy for the local asset library (BluCut / OpenChatCut).
//
// One rule set decides which downloaded assets may enter the approved
// collection, and the same rules re-check every record when it is indexed,
// searched and imported, so a hand-edited manifest cannot smuggle an asset in.
//
// Policy (deliberately strict; anything not listed is rejected):
//   accepted: CC0 1.0; verified public domain (with an accepted basis);
//             CC BY 1.0-4.0 (attribution recorded); the Pexels, Pixabay and
//             Unsplash platform licences (source-verified results only).
//   rejected: every NonCommercial and NoDerivatives variant; ShareAlike
//             (the edited video would have to be released under the same
//             licence); Sampling+; the Public Domain Mark without a verified
//             basis; unknown, missing or ambiguous licences.
// Creative Commons licences are not interchangeable: each is mapped by its
// exact identifier and version, never by a "starts with CC" test.

export const LICENCE_POLICY_VERSION = '2026-12-11.1';

export type ApprovedLicenceId =
  | 'CC0-1.0'
  | 'PUBLIC-DOMAIN'
  | 'CC-BY-1.0' | 'CC-BY-2.0' | 'CC-BY-2.5' | 'CC-BY-3.0' | 'CC-BY-4.0'
  | 'PEXELS-LICENSE' | 'PIXABAY-CONTENT-LICENSE' | 'UNSPLASH-LICENSE';

export interface LicenceTerms {
  readonly id: ApprovedLicenceId;
  readonly name: string;
  readonly version: string;
  readonly url: string;
  readonly commercialUse: true;
  readonly modification: true;
  readonly attributionRequired: boolean;
  /** Conditions the editor must keep honouring after approval. */
  readonly conditions: readonly string[];
}

const CC_BY_CONDITIONS = [
  'Credit the creator, the title, the source link and the licence (with its link) in the video description.',
  'State that the work was modified when it is edited (trimmed, cropped, recoloured, remixed).',
  'Do not imply that the creator endorses the video.',
] as const;

const PLATFORM_CONDITIONS = [
  'Do not sell or redistribute the unaltered file on its own (standalone resale).',
  'Recognisable people, brands, logos or trademarks may need separate clearance.',
  'Do not imply endorsement by people shown or by the creator.',
] as const;

function ccBy(version: '1.0' | '2.0' | '2.5' | '3.0' | '4.0'): LicenceTerms {
  return {
    id: `CC-BY-${version}` as ApprovedLicenceId,
    name: `Creative Commons Attribution ${version}`,
    version,
    url: `https://creativecommons.org/licenses/by/${version}/`,
    commercialUse: true,
    modification: true,
    attributionRequired: true,
    conditions: CC_BY_CONDITIONS,
  };
}

export const APPROVED_LICENCES: Readonly<Record<ApprovedLicenceId, LicenceTerms>> = {
  'CC0-1.0': {
    id: 'CC0-1.0', name: 'Creative Commons Zero (CC0) Public Domain Dedication', version: '1.0',
    url: 'https://creativecommons.org/publicdomain/zero/1.0/',
    commercialUse: true, modification: true, attributionRequired: false,
    conditions: ['Credit is not required; crediting the creator is still good practice.'],
  },
  'PUBLIC-DOMAIN': {
    id: 'PUBLIC-DOMAIN', name: 'Public domain (verified basis)', version: 'n/a',
    url: 'https://creativecommons.org/publicdomain/mark/1.0/',
    commercialUse: true, modification: true, attributionRequired: false,
    conditions: ['Keep the recorded public-domain basis with the asset.'],
  },
  'CC-BY-1.0': ccBy('1.0'),
  'CC-BY-2.0': ccBy('2.0'),
  'CC-BY-2.5': ccBy('2.5'),
  'CC-BY-3.0': ccBy('3.0'),
  'CC-BY-4.0': ccBy('4.0'),
  'PEXELS-LICENSE': {
    id: 'PEXELS-LICENSE', name: 'Pexels License', version: 'current',
    url: 'https://www.pexels.com/license/',
    commercialUse: true, modification: true, attributionRequired: false, conditions: PLATFORM_CONDITIONS,
  },
  'PIXABAY-CONTENT-LICENSE': {
    id: 'PIXABAY-CONTENT-LICENSE', name: 'Pixabay Content License', version: 'current',
    url: 'https://pixabay.com/service/license-summary/',
    commercialUse: true, modification: true, attributionRequired: false, conditions: PLATFORM_CONDITIONS,
  },
  'UNSPLASH-LICENSE': {
    id: 'UNSPLASH-LICENSE', name: 'Unsplash License', version: 'current',
    url: 'https://unsplash.com/license',
    commercialUse: true, modification: true, attributionRequired: false, conditions: PLATFORM_CONDITIONS,
  },
};

export type LicenceClassification =
  | { readonly status: 'approved'; readonly licence: LicenceTerms }
  | { readonly status: 'rejected'; readonly reason: string; readonly detected: string };

/**
 * Public-domain bases accepted from Wikimedia Commons file templates. Each is a
 * release by the author or an expiry that holds in life+70 (and therefore
 * life+60, e.g. India) jurisdictions. US-only bases (PD-US-expired, PD-1996,
 * PD-USGov) and "not copyrightable" bases (PD-ineligible, PD-textlogo, which
 * often cover logos and trademarks) are rejected: they are not worldwide.
 */
const ACCEPTED_PD_TEMPLATES = new Set([
  'PD-self', 'PD-author', 'PD-user', 'PD-user-w',
  'PD-old-70', 'PD-old-70-expired', 'PD-old-80', 'PD-old-80-expired',
  'PD-old-90', 'PD-old-100', 'PD-old-100-expired', 'PD-old-auto-expired',
]);

export function acceptedPublicDomainBasis(templates: readonly string[]): string | null {
  for (const raw of templates) {
    const name = raw.replace(/^Template:/, '').trim();
    if (ACCEPTED_PD_TEMPLATES.has(name)) return name;
  }
  return null;
}

const CC_VERSION = /^(1\.0|2\.0|2\.5|3\.0|4\.0)$/;

function rejected(reason: string, detected: string): LicenceClassification {
  return { status: 'rejected', reason, detected };
}

/** Classify a Creative Commons licence URL (the only CC input form trusted). */
export function classifyCreativeCommonsUrl(input: string): LicenceClassification {
  const detected = input.trim();
  let url: URL;
  try {
    url = new URL(detected.replace(/^http:/, 'https:'));
  } catch {
    return rejected('licence URL is not a valid URL', detected);
  }
  if (url.hostname !== 'creativecommons.org') return rejected('licence URL is not a creativecommons.org URL', detected);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] === 'publicdomain' && parts[1] === 'zero' && parts[2] === '1.0') {
    return { status: 'approved', licence: APPROVED_LICENCES['CC0-1.0'] };
  }
  if (parts[0] === 'publicdomain' && parts[1] === 'mark') {
    return rejected('Public Domain Mark is a label, not a licence; it needs a separately verified public-domain basis', detected);
  }
  if (parts[0] === 'licenses' && parts[1] === 'sampling+') {
    return rejected('Sampling+ restricts advertising use and whole-work use', detected);
  }
  if (parts[0] !== 'licenses' || !parts[1] || !parts[2]) return rejected('unrecognised Creative Commons URL', detected);
  const code = parts[1].toLowerCase();
  const version = parts[2];
  if (!CC_VERSION.test(version)) return rejected(`unrecognised Creative Commons version "${version}"`, detected);
  return classifyCreativeCommonsCode(code, version, detected);
}

/** Classify an exact CC licence code ("by", "by-nc", ...) and version. */
export function classifyCreativeCommonsCode(code: string, version: string, detected = `${code} ${version}`): LicenceClassification {
  const normalized = code.trim().toLowerCase();
  if (normalized.includes('sampling')) return rejected('Sampling+ restricts advertising use and whole-work use', detected);
  if (normalized.includes('nc')) return rejected('NonCommercial licences forbid commercial use', detected);
  if (normalized.includes('nd')) return rejected('NoDerivatives licences forbid the modifications editing needs', detected);
  if (normalized.includes('sa')) {
    return rejected('ShareAlike would require releasing the edited video under the same licence', detected);
  }
  if (normalized === 'cc0' && version === '1.0') return { status: 'approved', licence: APPROVED_LICENCES['CC0-1.0'] };
  if (normalized === 'by' && CC_VERSION.test(version)) {
    return { status: 'approved', licence: APPROVED_LICENCES[`CC-BY-${version}` as ApprovedLicenceId] };
  }
  return rejected(`unsupported licence "${code}"`, detected);
}

/**
 * Classify the licence fields Wikimedia Commons reports in imageinfo
 * extmetadata (License, e.g. "cc0", "cc-by-4.0", "pd", "cc-by-sa-3.0").
 * Public domain is only accepted with an accepted basis template.
 */
export function classifyCommonsLicence(
  licenseField: string,
  templates: readonly string[],
): LicenceClassification & { publicDomainBasis?: string } {
  const value = licenseField.trim().toLowerCase();
  if (!value) return rejected('Commons reports no licence', licenseField);
  if (value === 'pd') {
    const basis = acceptedPublicDomainBasis(templates);
    return basis
      ? { status: 'approved', licence: APPROVED_LICENCES['PUBLIC-DOMAIN'], publicDomainBasis: basis }
      : rejected('public-domain basis is US-only, ineligibility-based or unrecognised', `pd [${templates.join(', ')}]`);
  }
  if (value === 'cc0') return { status: 'approved', licence: APPROVED_LICENCES['CC0-1.0'] };
  const match = /^cc-([a-z-]+?)-(\d\.\d)$/.exec(value);
  if (!match) return rejected(`unsupported Commons licence "${licenseField}"`, licenseField);
  return classifyCreativeCommonsCode(match[1]!, match[2]!, licenseField);
}

/** Commons "Restrictions" values (personality rights, trademarks, ...) block approval. */
export const BLOCKING_COMMONS_TEMPLATES = [
  'Personality rights', 'Trademarked', 'Insignia', 'Copyvio', 'Delete', 'Speedydelete',
  'No permission since', 'No license since', 'No source since', 'Non-free', 'Deletion template tag',
  'Fair use', 'Copyright violation',
] as const;

export function blockingCommonsTemplate(templates: readonly string[]): string | null {
  for (const raw of templates) {
    const name = raw.replace(/^Template:/, '').trim();
    if (BLOCKING_COMMONS_TEMPLATES.some((blocked) => name === blocked || name.startsWith(`${blocked}/`))) return name;
  }
  return null;
}

export interface AttributionInput {
  readonly title: string;
  readonly creator: string;
  readonly sourceUrl: string;
  readonly licence: LicenceTerms;
  readonly modified?: boolean;
}

/** TASL attribution (Title, Author, Source, Licence), as CC recommends. */
export function attributionText(input: AttributionInput): string {
  const changes = input.modified === false ? '' : ' Edited for this video.';
  if (input.licence.id === 'CC0-1.0' || input.licence.id === 'PUBLIC-DOMAIN') {
    return `"${input.title}" by ${input.creator} (${input.sourceUrl}) — ${input.licence.name}.${changes}`;
  }
  return `"${input.title}" by ${input.creator} (${input.sourceUrl}), licensed under ${input.licence.name} (${input.licence.url}).${changes}`;
}
