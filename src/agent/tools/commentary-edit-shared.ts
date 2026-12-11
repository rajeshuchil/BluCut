// Small helpers shared by the commentary_edit actions (draft editing, tracks).
import type { AgentContext } from '../context';
import { makeDraft } from '../../editor/store';
import type { TimelineItem } from '../../editor/types';
import { hasOperationalTranscript } from '../../transcript/types';
import { findVariantByLang } from '../../transcript/variants';
import { transliterateWord } from '../../../shared/hinglish/transliterate';
import { identifyMediaRoles, type MediaRole } from '../commentary/roles';
import type { PlanWord } from '../commentary/phrases';
import { execEditItemTool } from './edit-item-tools';
import { makeWordFrameMapper } from './transcript-find';
import { HINGLISH_ROMAN_LANG } from './transcript-transliterate';

export type Args = Record<string, unknown>;

const ROLES: readonly MediaRole[] = ['main-footage', 'voiceover', 'b-roll', 'facecam', 'supporting'];

export function confirmedRoles(raw: unknown): Record<string, MediaRole> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, MediaRole] => typeof entry[1] === 'string' && ROLES.includes(entry[1] as MediaRole)));
}

export function trackByName(ctx: AgentContext, name: string): string | null {
  const tracks = ctx.getState().tracks ?? {};
  return Object.entries(tracks).find(([, track]) => track?.name === name)?.[0] ?? null;
}

export function ensureTrack(ctx: AgentContext, name: string, kind: 'video' | 'audio'): string {
  return trackByName(ctx, name) ?? ctx.commands.createTrack(kind, { name });
}

/** Run edit_item against a draft context and report the error, if any. */
export async function editItem(inner: AgentContext, args: Args): Promise<string | null> {
  const result = await execEditItemTool('edit_item', args, inner) as { error?: string; ok?: boolean; results?: Array<{ ok?: boolean; error?: string }> };
  if (result?.error) return result.error;
  const failed = result?.results?.find((r) => r.ok === false || r.error);
  return failed ? (failed.error ?? 'edit_item rejected an operation') : null;
}

export function draftContext(ctx: AgentContext) {
  const draft = makeDraft(ctx.getDoc());
  const inner: AgentContext = { ...ctx, commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc };
  return { draft, inner };
}

/** The transcribed voiceover clip on the timeline (detected role, then track name, then any audio). */
export function voiceoverItem(ctx: AgentContext): TimelineItem | null {
  const state = ctx.getState();
  const transcribed = state.items.filter((it) => (it.kind === 'audio' || it.kind === 'video') && hasOperationalTranscript(it));
  const roles = identifyMediaRoles(ctx.getDoc().assets, state.fps);
  return transcribed.find((it) => it.sourceAssetId && it.sourceAssetId === roles.voiceoverAssetId)
    ?? transcribed.find((it) => state.tracks?.[it.track]?.name === 'Voiceover')
    ?? transcribed.find((it) => it.kind === 'audio')
    ?? null;
}

/** Voiceover words in timeline frames, Roman script for matching (the Hinglish variant when present). */
export function planWords(item: TimelineItem, fps: number): PlanWord[] {
  const mapper = makeWordFrameMapper(item, fps);
  const roman = findVariantByLang(item.variants, HINGLISH_ROMAN_LANG, 'translation');
  const romanText = new Map((roman?.words ?? []).map((w) => [w.i, w.text] as const));
  return (item.transcript ?? []).flatMap((word, index): PlanWord[] => {
    const frames = mapper(index);
    if (!frames) return [];
    return [{ index, text: romanText.get(index) ?? transliterateWord(word.text), sourceText: word.text, fromFrame: frames.fromFrame, toFrame: frames.toFrame }];
  });
}
