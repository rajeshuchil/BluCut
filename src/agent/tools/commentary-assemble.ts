// commentary_edit roles / assemble: classify pool media and lay down the
// voiceover + main footage (see commentary-edit-tools.ts for the workflow).
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { identifyMediaRoles, type MediaRole } from '../commentary/roles';
import { confirmedRoles, draftContext, editItem, ensureTrack, type Args } from './commentary-edit-shared';

// ── roles ──────────────────────────────────────────────────────────────────
export function execRoles(args: Args, ctx: AgentContext): unknown {
  const report = identifyMediaRoles(ctx.getDoc().assets, ctx.getState().fps, confirmedRoles(args.roles));
  return {
    ok: true,
    ...report,
    next: report.needsConfirmation
      ? 'Ask the user these questions (ask_followup_questions), then call commentary_edit roles/assemble with roles:{assetId: role}.'
      : 'Roles are clear. Call commentary_edit action "assemble".',
  };
}

// ── assemble ───────────────────────────────────────────────────────────────
export async function execAssemble(args: Args, ctx: AgentContext): Promise<unknown> {
  const doc = ctx.getDoc();
  const fps = ctx.getState().fps;
  const report = identifyMediaRoles(doc.assets, fps, confirmedRoles(args.roles));
  const pick = (explicit: unknown, role: MediaRole): string | null => {
    if (typeof explicit === 'string' && doc.assets.some((a) => a.id === explicit)) return explicit;
    const found = report.assignments.find((a) => a.role === role && a.confidence !== 'low');
    return found?.assetId ?? null;
  };
  const voId = pick(args.voiceoverAssetId, 'voiceover');
  const mainId = pick(args.mainAssetId, 'main-footage');
  if (!voId) return { error: 'The voiceover is not identified with enough confidence.', needsConfirmation: true, questions: report.questions };
  const vo = doc.assets.find((a) => a.id === voId)!;
  const main = mainId ? doc.assets.find((a) => a.id === mainId) : undefined;
  const gameVolume = typeof args.gameAudioVolume === 'number' ? Math.min(1, Math.max(0, args.gameAudioVolume)) : 0.2;

  const { draft, inner } = draftContext(ctx);
  const onTimeline = (assetId: string): TimelineItem | undefined => inner.getState().items.find((it) => it.sourceAssetId === assetId);
  const placed: string[] = [];
  const reused: string[] = [];

  let voItem = onTimeline(vo.id);
  if (voItem) reused.push(`voiceover already on ${voItem.track}`);
  else {
    const track = ensureTrack(inner, 'Voiceover', 'audio');
    const error = await editItem(inner, { adds: [{ type: 'audio', assetId: vo.id, track, fromFrame: 0 }] });
    if (error) return { error: `could not place the voiceover: ${error}` };
    voItem = onTimeline(vo.id);
    placed.push(`voiceover "${vo.name}" on the Voiceover track`);
  }
  const voFrames = voItem?.durationInFrames ?? vo.durationInFrames;
  if (main) {
    let mainItem = onTimeline(main.id);
    if (mainItem) {
      reused.push(`main footage already on ${mainItem.track}`);
      // Importing into an empty project auto-places clips at full length and
      // full volume. Treat that untouched placement like our own: lower the
      // game audio and trim a tail that runs past the voiceover. Anything the
      // user already adjusted (volume, trim, position) is left alone.
      const untouched = mainItem.startFrame === 0 && (mainItem.srcInFrame ?? 0) === 0
        && mainItem.durationInFrames === main.durationInFrames;
      const update: Args = { type: 'video', itemId: mainItem.id };
      if ((mainItem.volume ?? 1) === 1) update.volume = gameVolume;
      if (untouched && mainItem.durationInFrames > voFrames) update.durationInFrames = voFrames;
      if (Object.keys(update).length > 2) {
        const error = await editItem(inner, { updates: [update] });
        if (error) return { error: `could not adjust the main footage: ${error}` };
        placed.push(`main footage${update.volume !== undefined ? `: game audio lowered to ${Math.round(gameVolume * 100)}%` : ''}${update.durationInFrames !== undefined ? ' (trimmed to the voiceover length)' : ''}`);
      }
      // Supporting role media (B-roll, facecam) that the import appended
      // after the main footage on its track would play after the voiceover
      // ends. The plan places them properly; remove those copies (the media
      // stays in the pool, and this whole step is one undo).
      const supporting = new Set([...report.bRollAssetIds, ...(report.facecamAssetId ? [report.facecamAssetId] : [])]);
      const mainEnd = mainItem.startFrame + mainItem.durationInFrames;
      const strays = inner.getState().items.filter((it) => it.track === mainItem!.track && it.id !== mainItem!.id
        && it.sourceAssetId !== undefined && supporting.has(it.sourceAssetId) && it.startFrame >= Math.min(mainEnd, voFrames));
      if (strays.length) {
        const error = await editItem(inner, { deletes: strays.map((it) => ({ type: it.kind, itemId: it.id })) });
        if (error) return { error: `could not tidy auto-placed clips: ${error}` };
        placed.push(`removed ${strays.length} auto-placed supporting clip(s) after the main footage (${strays.map((it) => it.name ?? it.id).join(', ')}); the plan places B-roll and facecam on their own tracks`);
      }
    } else {
      const state = inner.getState();
      const bottom = (state.trackOrder ?? []).filter((id) => state.tracks?.[id]?.kind === 'video').at(-1);
      const bottomFree = bottom && !state.items.some((it) => it.track === bottom);
      const track = bottomFree ? bottom! : ensureTrack(inner, 'Main footage', 'video');
      const add: Args = { type: 'video', assetId: main.id, track, fromFrame: 0 };
      if (main.durationInFrames > voFrames) add.durationInFrames = voFrames;
      const error = await editItem(inner, { adds: [add] });
      if (error) return { error: `could not place the main footage: ${error}` };
      mainItem = onTimeline(main.id);
      if (mainItem) {
        const volumeError = await editItem(inner, { updates: [{ type: 'video', itemId: mainItem.id, volume: gameVolume }] });
        if (volumeError) return { error: `could not lower the game audio: ${volumeError}` };
      }
      placed.push(`main footage "${main.name}" from 0${add.durationInFrames ? ' (trimmed to the voiceover length)' : ''}, game audio at ${Math.round(gameVolume * 100)}%`);
    }
  }
  if (placed.length) ctx.commands.applyDoc(draft.getDoc());
  const voTrack = ctx.getState().items.find((it) => it.sourceAssetId === vo.id)?.track;
  return {
    ok: true,
    placed,
    reused,
    voiceoverTrack: voTrack,
    mainFootage: main ? main.name : null,
    ...(main ? {} : { note: 'No main footage identified; confirm it with roles or pass mainAssetId if there is one.' }),
    next: `transcribe_track {track:"${voTrack}", language:"hi"} (skipped automatically if already transcribed), then manage_transcript {action:"transliterate_roman", track:"${voTrack}"}, then commentary_edit plan.`,
  };
}
