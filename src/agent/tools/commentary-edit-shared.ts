// Small helpers shared by the commentary_edit actions (draft editing, tracks).
import type { AgentContext } from '../context';
import { makeDraft } from '../../editor/store';
import type { MediaRole } from '../commentary/roles';
import { execEditItemTool } from './edit-item-tools';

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
