// Media-role identification for the voiceover-led commentary workflow.
//
// Pure: works from what the media pool already records (kind, duration, size,
// display name, original file name/path, library provenance). Nothing is
// uploaded or analysed again. A role is "high" confidence only with an explicit
// signal (the library's Incoming/<role> folders or a clear file-name keyword);
// anything weaker is reported so the agent asks the user to confirm.
import type { MediaAsset } from '../../editor/mediaTypes';

export type MediaRole = 'main-footage' | 'voiceover' | 'b-roll' | 'facecam' | 'supporting';
export type RoleConfidence = 'high' | 'medium' | 'low';

export interface RoleAssignment {
  readonly assetId: string;
  readonly name: string;
  readonly kind: MediaAsset['kind'];
  readonly durationSeconds: number;
  readonly role: MediaRole;
  readonly confidence: RoleConfidence;
  readonly evidence: string;
}

export interface RoleReport {
  readonly assignments: RoleAssignment[];
  readonly voiceoverAssetId: string | null;
  readonly mainFootageAssetId: string | null;
  readonly facecamAssetId: string | null;
  readonly bRollAssetIds: string[];
  readonly needsConfirmation: boolean;
  readonly questions: string[];
}

const PATH_ROLES: ReadonlyArray<[RegExp, MediaRole]> = [
  [/[\\/]incoming[\\/]voiceovers?[\\/]/i, 'voiceover'],
  [/[\\/]incoming[\\/]main-footage[\\/]/i, 'main-footage'],
  [/[\\/]incoming[\\/]b-roll[\\/]/i, 'b-roll'],
  [/[\\/]incoming[\\/]facecam[\\/]/i, 'facecam'],
];

const NAME_ROLES: ReadonlyArray<[RegExp, MediaRole]> = [
  [/(^|[^a-z])(vo|voice[ _-]?over|narration|commentary|mic|dub|awaaz|aawaz)([^a-z]|$)/i, 'voiceover'],
  [/(^|[^a-z])(face[ _-]?cam|webcam|selfie|face|cam)([^a-z]|$)/i, 'facecam'],
  [/(^|[^a-z])(b[ _-]?roll|cutaway|insert)([^a-z]|$)/i, 'b-roll'],
  [/(^|[^a-z])(gameplay|game[ _-]?play|main|footage|recording|obs|capture|stream)([^a-z]|$)/i, 'main-footage'],
];

const seconds = (asset: MediaAsset, fps: number): number => Math.round((asset.durationInFrames / fps) * 10) / 10;

function explicitRole(asset: MediaAsset): { role: MediaRole; evidence: string } | null {
  const path = asset.originalFilePath ?? '';
  for (const [pattern, role] of PATH_ROLES) if (pattern.test(path)) return { role, evidence: `stored in the library's ${role} folder` };
  const label = `${asset.sourceFilename ?? ''} ${asset.name}`;
  for (const [pattern, role] of NAME_ROLES) {
    if (!pattern.test(label)) continue;
    // A file-name hint must agree with the media kind to count as explicit.
    if (role === 'voiceover' && asset.kind !== 'audio' && asset.kind !== 'video') continue;
    if ((role === 'main-footage' || role === 'b-roll') && asset.kind !== 'video') continue;
    if (role === 'facecam' && asset.kind !== 'image' && asset.kind !== 'video') continue;
    return { role, evidence: `file name "${asset.sourceFilename ?? asset.name}" says ${role}` };
  }
  return null;
}

/**
 * Classify every user-imported pool asset. Library assets (licence-verified
 * memes/SFX/music) are always "supporting" and never need confirmation.
 * `confirmed` (assetId → role) is the user's answer and always wins.
 */
export function identifyMediaRoles(
  assets: readonly MediaAsset[],
  fps: number,
  confirmed: Readonly<Record<string, MediaRole>> = {},
): RoleReport {
  const media = assets.filter((asset) => asset.kind === 'video' || asset.kind === 'audio' || asset.kind === 'image');
  const assignments = new Map<string, RoleAssignment>();
  const assign = (asset: MediaAsset, role: MediaRole, confidence: RoleConfidence, evidence: string): void => {
    assignments.set(asset.id, { assetId: asset.id, name: asset.name, kind: asset.kind, durationSeconds: seconds(asset, fps), role, confidence, evidence });
  };

  const open: MediaAsset[] = [];
  for (const asset of media) {
    const userRole = confirmed[asset.id];
    if (userRole) assign(asset, userRole, 'high', 'confirmed by the user');
    else if (asset.libraryAsset) assign(asset, 'supporting', 'high', `licence-verified library asset (${asset.libraryAsset.licenceId})`);
    else {
      const explicit = explicitRole(asset);
      if (explicit) assign(asset, explicit.role, 'high', explicit.evidence);
      else open.push(asset);
    }
  }

  const taken = (role: MediaRole): boolean => [...assignments.values()].some((a) => a.role === role);
  // Voiceover: the only (or longest) unclaimed audio file.
  const audio = open.filter((asset) => asset.kind === 'audio').sort((a, b) => b.durationInFrames - a.durationInFrames);
  if (audio.length && !taken('voiceover')) {
    assign(audio[0]!, 'voiceover', audio.length === 1 ? 'medium' : 'low',
      audio.length === 1 ? 'the only audio-only file' : 'the longest of several audio-only files');
  }
  for (const extra of audio) {
    if (!assignments.has(extra.id)) assign(extra, 'supporting', 'low', 'additional audio file');
  }
  // Main footage: the longest unclaimed landscape video; other videos are B-roll.
  const videos = open.filter((asset) => asset.kind === 'video' && !assignments.has(asset.id))
    .sort((a, b) => b.durationInFrames - a.durationInFrames);
  const landscape = videos.filter((asset) => !asset.width || !asset.height || asset.width >= asset.height);
  if (landscape.length && !taken('main-footage')) {
    const longest = landscape[0]!;
    const clearlyLongest = landscape.length === 1 || longest.durationInFrames >= 2 * landscape[1]!.durationInFrames;
    assign(longest, 'main-footage', clearlyLongest ? 'medium' : 'low',
      landscape.length === 1 ? 'the only landscape video' : clearlyLongest ? 'by far the longest video' : 'the longest video, but others are similar in length');
  }
  for (const video of videos) {
    if (assignments.has(video.id)) continue;
    const portrait = !!video.width && !!video.height && video.height > video.width;
    assign(video, portrait ? 'facecam' : 'b-roll', 'low', portrait ? 'portrait video (possible facecam)' : 'shorter video (likely B-roll)');
  }
  // Images: a single unclaimed image is a facecam candidate, never certain.
  for (const image of open.filter((asset) => asset.kind === 'image' && !assignments.has(asset.id))) {
    assign(image, !taken('facecam') ? 'facecam' : 'supporting', 'low', 'image without a facecam hint in its name');
  }

  const list = media.map((asset) => assignments.get(asset.id)!).filter(Boolean);
  const first = (role: MediaRole): string | null => {
    const candidates = list.filter((a) => a.role === role);
    return candidates.find((a) => a.confidence === 'high')?.assetId ?? candidates[0]?.assetId ?? null;
  };
  const questions: string[] = [];
  const unsure = list.filter((a) => a.confidence === 'low' && a.role !== 'supporting');
  for (const a of unsure) questions.push(`Is "${a.name}" (${a.kind}, ${a.durationSeconds}s) your ${a.role.replace('-', ' ')}? (${a.evidence})`);
  for (const role of ['voiceover', 'main-footage'] as const) {
    const matches = list.filter((a) => a.role === role);
    if (matches.length > 1) questions.push(`Several files look like the ${role.replace('-', ' ')}: ${matches.map((a) => `"${a.name}"`).join(', ')}. Which one is it?`);
  }
  if (!first('voiceover')) questions.push('Which file is your voiceover? No audio file was recognised.');
  return {
    assignments: list,
    voiceoverAssetId: first('voiceover'),
    mainFootageAssetId: first('main-footage'),
    facecamAssetId: first('facecam'),
    bRollAssetIds: list.filter((a) => a.role === 'b-roll').map((a) => a.assetId),
    needsConfirmation: questions.length > 0,
    questions,
  };
}
