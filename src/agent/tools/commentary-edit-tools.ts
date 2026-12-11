// commentary_edit — the voiceover-led Hindi/Hinglish commentary workflow.
//
// One tool, four actions, built entirely on existing machinery:
//   roles    — classify pool media (main footage / voiceover / B-roll / facecam).
//   assemble — place voiceover + main footage (edit_item), game audio lowered.
//   plan     — read the voiceover transcript (transcribe_track + the
//              transliterate_roman variant), find cues, query the APPROVED asset
//              library, and return a structured plan. Read-only.
//   apply    — import the chosen library assets (import_library_assets, keeps
//              licence provenance), create named tracks, and execute the plan
//              through edit_item. Everything happens on ONE private draft that is
//              published once, so the whole edit is a single undo step and the
//              normal proposal/autosave path applies. Original media is only
//              referenced, never modified.
import { agentAutoApply } from '../approval-mode';
import type { AgentContext } from '../context';
import type { AgentToolSchema } from '../tool-schema';
import type { TimelineItem } from '../../editor/types';
import { findVariantByLang } from '../../transcript/variants';
import { isLibraryCategory } from '../../../shared/asset-library/types';
import { identifyMediaRoles } from '../commentary/roles';
import {
  buildCommentaryPlan,
  DEFAULT_PLAN_OPTIONS,
  type BRollFinder,
  type CommentaryPlan,
  type Density,
  type FacecamPosition,
  type LibraryHit,
  type LibrarySearch,
  type PlanEntry,
  type PlanOptions,
} from '../commentary/plan';
import { execAssetLibraryToolWithHttp, type AssetLibraryHttp } from './asset-library-tools';
import { execAssemble, execRoles } from './commentary-assemble';
import { confirmedRoles, draftContext, editItem, ensureTrack, planWords, voiceoverItem, type Args } from './commentary-edit-shared';
import { execAlignScript, resolveScript, scriptSummary } from './commentary-script';
import { HINGLISH_ROMAN_LANG } from './transcript-transliterate';

const POSITIONS: readonly FacecamPosition[] = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];

export const COMMENTARY_EDIT_TOOL_SCHEMAS: AgentToolSchema[] = [{
  name: 'commentary_edit',
  description: [
    'Voiceover-led Hindi/Hinglish commentary editing (personal "Hindi Commentary Comedy Editor" workflow).',
    'Order: roles → (ask the user to confirm unclear roles) → assemble → transcribe_track {track: voiceover track, language:"hi"}',
    '→ manage_transcript {action:"transliterate_roman"} → [align_script when the user gave a written script] → plan → show the plan → apply.',
    'roles: classify pool media as main-footage / voiceover / b-roll / facecam / supporting with confidence and questions.',
    'assemble: place the voiceover (primary audio) and main footage from 0, game audio lowered; skips what is already placed.',
    'plan: read-only. Finds jokes, punchlines, sarcasm, shock, fails, wins, awkward beats, dramatic turns and topic changes in the',
    'voiceover, then picks ONLY approved library assets whose tags match each moment (memes, stickers, reaction clips, SFX, music),',
    'punch-in zooms, a ducked music bed with a silence beat, optional B-roll and facecam. Moments without a relevant asset are skipped',
    'and listed — never filled with random assets. Returns planId and every entry with start/end, sourceAssetId, track, operation, effect, reason.',
    'align_script: read-only; lines the user\'s written script up with the actual transcript and reports which sentences were spoken,',
    'paraphrased or missing and what was ad-libbed. plan uses the script (passed or remembered) for context: [sfx:/meme:/broll:/zoom] directions',
    'and cue words on SPOKEN lines guide asset choice, the recording decides timing, unspoken lines never get an edit.',
    'apply: executes a plan (planId, or an edited plan object) as one undoable timeline change; returns created items and required CC BY credits.',
  ].join(' '),
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['roles', 'assemble', 'align_script', 'plan', 'apply'] },
      roles: { type: 'object', description: 'User-confirmed roles: {"<poolAssetId>": "main-footage"|"voiceover"|"b-roll"|"facecam"|"supporting"}.' },
      voiceoverAssetId: { type: 'string', description: 'assemble: pool asset id of the voiceover (overrides detection).' },
      mainAssetId: { type: 'string', description: 'assemble: pool asset id of the main footage (overrides detection).' },
      gameAudioVolume: { type: 'number', minimum: 0, maximum: 1, description: 'assemble: main footage audio level under the voiceover (default 0.2).' },
      sfx: { type: 'string', enum: ['normal', 'light', 'off'], description: 'plan: sound-effect density (default normal).' },
      memes: { type: 'string', enum: ['normal', 'light', 'off'], description: 'plan: meme/sticker/reaction density (default normal).' },
      zooms: { type: 'boolean', description: 'plan: punch-in zooms on the main footage at reactions (default true).' },
      music: { type: 'string', description: 'plan: "auto" (pick by mood, default), "off", or a library asset id.' },
      facecam: {
        type: 'object',
        description: 'plan: facecam overlay. {assetId?, position?: bottom-right|bottom-left|top-right|top-left, size?: 0.1–0.6 of the canvas (default 0.28), startSeconds?, endSeconds?, enabled?}. Omit assetId to use the detected facecam.',
      },
      script: {
        type: 'string',
        description: 'align_script/plan: the written voiceover script, verbatim (Devanagari or Roman). Optional directions in [brackets]: [sfx: sad trombone], [meme: facepalm], [broll: map], [zoom], [punchline], [pause]; "# Heading" lines mark a new section. Remembered for this voiceover, so later calls may omit it; "" forgets it.',
      },
      planId: { type: 'string', description: 'apply: id returned by plan.' },
      plan: { type: 'object', description: 'apply: a plan object (as returned by plan, optionally with entries removed or retimed).' },
    },
    required: ['action'],
  },
}];

export const COMMENTARY_EDIT_TOOL_NAMES = new Set(COMMENTARY_EDIT_TOOL_SCHEMAS.map((schema) => schema.name));

export interface CommentaryDeps {
  readonly http: AssetLibraryHttp;
  readonly findBRoll?: BRollFinder;
}

const plans = new Map<string, CommentaryPlan>();
const MAX_CACHED_PLANS = 8;

const defaultHttp: AssetLibraryHttp = {
  getJson: async (url) => {
    const response = await fetch(url);
    const body = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(body?.error ?? `asset library request failed with HTTP ${response.status}`);
    return body;
  },
  postJson: async (url, payload) => {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const body = await response.json().catch(() => null) as { error?: string } | null;
    if (!response.ok) throw new Error(body?.error ?? `asset library request failed with HTTP ${response.status}`);
    return body;
  },
};

async function defaultFindBRoll(ctx: AgentContext): Promise<BRollFinder> {
  const { execSearchMedia } = await import('./media-search');
  return async (text, ids) => {
    const result = await execSearchMedia({ query: text.slice(0, 200), limit: 8 }, ctx) as {
      hits?: Array<{ assetId: string; sourceStartMs: number; sourceEndMs: number; score: number; modality: string }>;
    };
    const hit = (result.hits ?? []).find((h) => ids.includes(h.assetId) && h.score >= 0.25);
    return hit ? { assetId: hit.assetId, sourceStartMs: hit.sourceStartMs, sourceEndMs: hit.sourceEndMs, why: `${hit.modality} match in your B-roll (score ${hit.score.toFixed(2)})` } : null;
  };
}

// ── plan ───────────────────────────────────────────────────────────────────
function libraryHits(raw: unknown): LibraryHit[] {
  const results = (raw as { results?: unknown[] } | null)?.results ?? [];
  return results.flatMap((r): LibraryHit[] => {
    const hit = r as Partial<LibraryHit> & { licence?: Partial<LibraryHit['licence']> };
    if (typeof hit.id !== 'string' || !hit.licence || typeof hit.category !== 'string' || !isLibraryCategory(hit.category)) return [];
    return [{
      id: hit.id, title: String(hit.title ?? ''), category: hit.category, type: (hit.type ?? 'image') as LibraryHit['type'],
      description: String(hit.description ?? ''), tags: Array.isArray(hit.tags) ? hit.tags.map(String) : [],
      ...(typeof hit.durationSeconds === 'number' ? { durationSeconds: hit.durationSeconds } : {}),
      licence: { id: String(hit.licence.id ?? ''), attributionRequired: hit.licence.attributionRequired === true, attributionText: String(hit.licence.attributionText ?? '') },
    }];
  });
}

function librarySearch(http: AssetLibraryHttp): LibrarySearch {
  const cache = new Map<string, Promise<LibraryHit[]>>();
  return (query, options) => {
    const params = new URLSearchParams({ q: query, limit: '8' });
    if (options.category) params.set('category', options.category);
    if (options.type) params.set('type', options.type);
    const key = params.toString();
    if (!cache.has(key)) cache.set(key, http.getJson(`/api/asset-library/search?${key}`).then(libraryHits));
    return cache.get(key)!;
  };
}

const density = (value: unknown, fallback: Density): Density => (value === 'off' || value === 'light' || value === 'normal' ? value : fallback);

async function execPlan(args: Args, ctx: AgentContext, deps: CommentaryDeps): Promise<unknown> {
  const state = ctx.getState();
  const fps = state.fps;
  const vo = voiceoverItem(ctx);
  if (!vo) return { error: 'No transcribed voiceover on the timeline. Run commentary_edit assemble, then transcribe_track {language:"hi"} on its track.' };
  const words = planWords(vo, fps);
  if (!words.length) return { error: 'The voiceover transcript has no playable words.' };
  const script = resolveScript(args.script, vo, words);
  if (script.error) return { error: script.error };
  const roles = identifyMediaRoles(ctx.getDoc().assets, fps, confirmedRoles(args.roles));
  const bottom = (state.trackOrder ?? []).filter((id) => state.tracks?.[id]?.kind === 'video');
  const mainItem = state.items.find((it) => it.kind === 'video' && it.sourceAssetId && it.sourceAssetId === roles.mainFootageAssetId)
    ?? state.items.filter((it) => it.kind === 'video' && (it.track === bottom.at(-1) || state.tracks?.[it.track]?.name === 'Main footage'))
      .sort((a, b) => b.durationInFrames - a.durationInFrames)[0];

  const facecamArgs = (args.facecam && typeof args.facecam === 'object' ? args.facecam : {}) as Args;
  const facecamAsset = typeof facecamArgs.assetId === 'string' ? facecamArgs.assetId
    : roles.assignments.find((a) => a.role === 'facecam' && a.confidence !== 'low')?.assetId;
  const voStart = vo.startFrame;
  const voEnd = vo.startFrame + vo.durationInFrames;
  const seconds = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value * fps) + voStart : fallback;
  const facecam: PlanOptions['facecam'] = facecamArgs.enabled === false || !facecamAsset || !ctx.getDoc().assets.some((a) => a.id === facecamAsset)
    ? null
    : {
      assetId: facecamAsset,
      position: POSITIONS.includes(facecamArgs.position as FacecamPosition) ? facecamArgs.position as FacecamPosition : 'bottom-right',
      size: typeof facecamArgs.size === 'number' ? Math.min(0.6, Math.max(0.1, facecamArgs.size)) : 0.28,
      startFrame: Math.max(voStart, seconds(facecamArgs.startSeconds, voStart)),
      endFrame: Math.min(voEnd, seconds(facecamArgs.endSeconds, voEnd)),
    };
  const options: PlanOptions = {
    ...DEFAULT_PLAN_OPTIONS,
    sfx: density(args.sfx, 'normal'),
    memes: density(args.memes, 'normal'),
    zooms: args.zooms !== false,
    music: typeof args.music === 'string' && args.music.trim() ? args.music.trim() : 'auto',
    facecam,
  };
  let plan: CommentaryPlan;
  try {
    plan = await buildCommentaryPlan({
      fps,
      words,
      voiceover: { itemId: vo.id, startFrame: voStart, endFrame: voEnd },
      main: mainItem ? { itemId: mainItem.id, startFrame: mainItem.startFrame, endFrame: mainItem.startFrame + mainItem.durationInFrames, hasScaleKeyframes: !!mainItem.keyframes?.scale?.length } : null,
      bRollAssetIds: roles.bRollAssetIds.filter((id) => roles.assignments.some((a) => a.assetId === id && a.confidence !== 'low')),
      ...(script.alignment ? { script: script.alignment } : {}),
    }, librarySearch(deps.http), options, deps.findBRoll ?? await defaultFindBRoll(ctx).catch(() => undefined));
  } catch (error) {
    return { error: `planning failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const planId = `plan_${crypto.randomUUID().slice(0, 8)}`;
  plans.set(planId, plan);
  while (plans.size > MAX_CACHED_PLANS) plans.delete(plans.keys().next().value!);
  return {
    ok: true,
    planId,
    summary: plan.summary,
    voiceover: { itemId: vo.id, seconds: plan.durationSeconds, romanScript: !!findVariantByLang(vo.variants, HINGLISH_ROMAN_LANG, 'translation') },
    script: script.alignment ? scriptSummary(script.alignment, script.source) : { used: false },
    entries: plan.entries.map(({ params: _params, ...entry }) => entry),
    skipped: plan.skipped.slice(0, 30),
    attributionRequired: plan.attribution,
    next: 'Show the user the plan (entries with reasons). Then commentary_edit apply {planId}. To drop or move entries, pass an edited plan object instead.',
  };
}

// ── apply ──────────────────────────────────────────────────────────────────
const LIBRARY_OPS = new Set(['add-sfx', 'add-meme', 'add-reaction-clip', 'music-bed']);
const OPERATIONS = new Set(['add-sfx', 'add-meme', 'add-reaction-clip', 'add-b-roll', 'zoom', 'music-bed', 'silence', 'facecam']);
const TRACKS: Readonly<Record<string, { name: string; kind: 'video' | 'audio' }>> = {
  'B-roll': { name: 'B-roll', kind: 'video' },
  Facecam: { name: 'Facecam', kind: 'video' },
  Memes: { name: 'Memes', kind: 'video' },
  SFX: { name: 'SFX', kind: 'audio' },
  Music: { name: 'Music', kind: 'audio' },
};

function resolvePlan(args: Args): CommentaryPlan | { error: string } {
  if (typeof args.planId === 'string' && plans.has(args.planId)) {
    const cached = plans.get(args.planId)!;
    if (!args.plan) return cached;
    // An edited plan keeps the cached entries' parameters for the ids it keeps.
    const edited = args.plan as Partial<CommentaryPlan>;
    if (!Array.isArray(edited.entries)) return { error: 'plan.entries must be an array' };
    const byId = new Map(cached.entries.map((e) => [e.id, e]));
    const entries = edited.entries.flatMap((raw) => {
      const base = byId.get(String((raw as PlanEntry).id));
      if (!base) return [];
      const startFrame = Number.isInteger((raw as PlanEntry).startFrame) ? (raw as PlanEntry).startFrame : base.startFrame;
      const shift = startFrame - base.startFrame;
      return [{ ...base, startFrame, endFrame: base.endFrame + shift }];
    });
    return { ...cached, entries };
  }
  if (args.plan && typeof args.plan === 'object') {
    const plan = args.plan as CommentaryPlan;
    if (plan.version !== 1 || !Array.isArray(plan.entries) || typeof plan.fps !== 'number') return { error: 'plan must be a commentary plan object returned by commentary_edit plan' };
    return plan;
  }
  return { error: typeof args.planId === 'string' ? `plan ${args.planId} is no longer cached; run commentary_edit plan again` : 'apply needs planId or plan' };
}

function musicVolumeKeyframes(entry: PlanEntry, itemStart: number, duration: number, fps: number): Array<{ frame: number; value: number; easing?: string }> {
  const under = Number(entry.params.under ?? 0.1);
  const up = Number(entry.params.inPauses ?? 0.28);
  const ramp = Math.round(fps * 0.25);
  const points = new Map<number, number>();
  const set = (frame: number, value: number): void => {
    const local = Math.round(frame - itemStart);
    if (local >= 0 && local <= duration) points.set(local, value);
  };
  set(itemStart, under);
  for (const [from, to] of (entry.params.pauses as Array<[number, number]> | undefined) ?? []) {
    if (to - from < 2 * ramp + 2) continue;
    set(from, under); set(from + ramp, up); set(to - ramp, up); set(to, under);
  }
  const silence = entry.params.silence as [number, number] | null | undefined;
  if (silence && silence[1] - silence[0] > 6) {
    for (const [frame] of [...points].filter(([f]) => f >= silence[0] - itemStart - ramp && f <= silence[1] - itemStart + ramp)) points.delete(frame);
    set(silence[0], under); set(silence[0] + 3, 0); set(silence[1] - 3, 0); set(silence[1], under);
  }
  return [...points].sort((a, b) => a[0] - b[0]).slice(0, 240).map(([frame, value]) => ({ frame, value, easing: 'ease-in-out' }));
}

async function execApply(args: Args, ctx: AgentContext, deps: CommentaryDeps): Promise<unknown> {
  const resolved = resolvePlan(args);
  if ('error' in resolved) return resolved;
  const plan = resolved;
  const fps = ctx.getState().fps;
  if (plan.fps !== fps) return { error: `plan was made at ${plan.fps} fps but the timeline is ${fps} fps; plan again` };
  const problems: string[] = [];
  const entries = plan.entries.filter((entry) => {
    const ok = OPERATIONS.has(entry.operation) && Number.isInteger(entry.startFrame) && Number.isInteger(entry.endFrame)
      && entry.startFrame >= 0 && entry.endFrame > entry.startFrame && typeof entry.sourceAssetId === 'string';
    if (!ok) problems.push(`${entry.id}: invalid entry`);
    return ok;
  });

  const { draft, inner } = draftContext(ctx);
  // 1. Library assets: import by id (server re-verifies licence + file integrity;
  //    provenance is stamped on the pool asset). Already-imported ids are reused.
  const libraryIds = [...new Set(entries.filter((e) => LIBRARY_OPS.has(e.operation)).map((e) => e.sourceAssetId))];
  const poolOf = new Map<string, string>();
  const indexPool = (): void => {
    for (const asset of inner.getDoc().assets) if (asset.libraryAsset) poolOf.set(asset.libraryAsset.libraryAssetId, asset.id);
  };
  indexPool();
  const toImport = libraryIds.filter((id) => !poolOf.has(id));
  if (toImport.length) {
    const imported = await execAssetLibraryToolWithHttp('import_library_assets', { ids: toImport.slice(0, 20) }, inner, deps.http) as { error?: string; errors?: Array<{ id: string; error: string }> };
    if (imported.error) return { error: `library import failed: ${imported.error}` };
    for (const e of imported.errors ?? []) problems.push(`${e.id}: ${e.error}`);
    indexPool();
  }

  // 2. Tracks (named, reused when present). Created bottom-up so memes sit on top.
  const needed = new Set(entries.map((e) => e.track));
  const trackIds = new Map<string, string>();
  for (const key of ['B-roll', 'Facecam', 'Memes', 'SFX', 'Music']) {
    if (needed.has(key as PlanEntry['track'])) trackIds.set(key, ensureTrack(inner, TRACKS[key]!.name, TRACKS[key]!.kind));
  }

  // 3. Place each clip and immediately set its level/trim/transform, one at a
  //    time on the draft, so a long sound is trimmed before the next one lands
  //    on the same track (no collisions, no shifted clips).
  type Placement = { entry: PlanEntry; assetId: string; kind: string; track: string };
  const created: TimelineItem[] = [];
  let placedCount = 0;
  const updateFor = (p: Placement, item: TimelineItem): Args => {
    const { entry } = p;
    if (entry.operation === 'add-sfx') {
      const max = Math.round(Number(entry.params.maxSeconds ?? 2) * fps);
      return { type: 'audio', itemId: item.id, volume: Number(entry.params.volume ?? 0.6), ...(item.durationInFrames > max ? { durationInFrames: max } : {}) };
    }
    if (entry.operation === 'music-bed') {
      const duration = Math.min(item.durationInFrames, entry.endFrame - entry.startFrame);
      return {
        type: 'audio', itemId: item.id, durationInFrames: duration, fadeInSeconds: 1, fadeOutSeconds: 1.5,
        keyframes: { volume: musicVolumeKeyframes(entry, item.startFrame, duration, fps) },
      };
    }
    if (entry.operation === 'facecam') return { type: p.kind, itemId: item.id, transform: entry.params.transform, ...(p.kind === 'video' ? { volume: 0 } : {}) };
    if (entry.operation === 'add-b-roll') return { type: 'video', itemId: item.id, volume: 0 };
    return {
      type: p.kind, itemId: item.id, transform: entry.params.transform,
      fadeInSeconds: Number(entry.params.fadeInSeconds ?? 0.1), fadeOutSeconds: Number(entry.params.fadeOutSeconds ?? 0.15),
      ...(p.kind === 'video' ? { volume: 0 } : {}),
    };
  };
  for (const entry of entries) {
    if (entry.operation === 'zoom' || entry.operation === 'silence') continue;
    const assetId = LIBRARY_OPS.has(entry.operation) ? poolOf.get(entry.sourceAssetId) : entry.sourceAssetId;
    const asset = assetId ? inner.getDoc().assets.find((a) => a.id === assetId) : undefined;
    if (!asset) {
      problems.push(`${entry.id}: asset ${entry.sourceAssetId} is not available in the project`);
      continue;
    }
    const placement: Placement = { entry, assetId: asset.id, kind: asset.kind, track: trackIds.get(entry.track)! };
    const add: Args = { type: asset.kind, assetId: asset.id, track: placement.track, fromFrame: entry.startFrame };
    if (asset.kind !== 'audio') {
      if (entry.operation === 'add-b-roll' && typeof entry.params.sourceStartMs === 'number') {
        add.sourceStartMs = entry.params.sourceStartMs;
        add.sourceEndMs = entry.params.sourceStartMs + Math.round(((entry.endFrame - entry.startFrame) / fps) * 1000);
      } else {
        add.durationInFrames = entry.endFrame - entry.startFrame;
      }
    }
    const before = new Set(inner.getState().items.map((it) => it.id));
    const addError = await editItem(inner, { adds: [add] });
    if (addError) return { error: `timeline placement failed for ${entry.id}, nothing was changed: ${addError}` };
    const item = inner.getState().items.find((it) => !before.has(it.id) && it.sourceAssetId === asset.id);
    if (!item) {
      problems.push(`${entry.id}: placed clip not found after add`);
      continue;
    }
    if (item.startFrame !== entry.startFrame) problems.push(`${entry.id}: placed at frame ${item.startFrame} instead of ${entry.startFrame} (track was occupied)`);
    const updateError = await editItem(inner, { updates: [updateFor(placement, item)] });
    if (updateError) return { error: `timeline update failed for ${entry.id}, nothing was changed: ${updateError}` };
    created.push(inner.getState().items.find((it) => it.id === item.id)!);
    placedCount += 1;
  }

  // 4. Punch-in zooms: one scale-keyframe update on the main footage.
  const updates: Args[] = [];
  const zooms = entries.filter((e) => e.operation === 'zoom');
  if (zooms.length) {
    const main = inner.getState().items.find((it) => it.id === zooms[0]!.sourceAssetId);
    if (!main) problems.push('zoom: the main footage clip is no longer on the timeline');
    else if (main.keyframes?.scale?.length) problems.push('zoom: the main footage already has scale keyframes; zooms skipped to keep your edits');
    else {
      const scale: Array<{ frame: number; value: number; easing?: string }> = [];
      for (const zoom of zooms.sort((a, b) => a.startFrame - b.startFrame)) {
        const peak = Number(zoom.params.peakScale ?? 1.15);
        const s = zoom.startFrame - main.startFrame;
        const e = Math.min(main.durationInFrames, zoom.endFrame - main.startFrame);
        if (s < 0 || e - s < 12) continue;
        scale.push({ frame: s, value: 1, easing: 'ease-out' }, { frame: s + 4, value: peak }, { frame: e - 8, value: peak, easing: 'ease-in-out' }, { frame: e, value: 1 });
      }
      if (scale.length) updates.push({ type: 'video', itemId: main.id, keyframes: { scale } });
    }
  }
  if (updates.length) {
    const error = await editItem(inner, { updates });
    if (error) return { error: `timeline update failed, nothing was changed: ${error}` };
  }

  // 5. Publish once: one undo step, normal autosave.
  ctx.commands.applyDoc(draft.getDoc());
  const credits = await execAssetLibraryToolWithHttp('list_library_attributions', {}, ctx, deps.http) as { descriptionCredits?: string[] };
  // In manual approval mode the change is only a proposal until the user accepts it.
  const pending = (ctx.getApprovalMode?.() ?? (agentAutoApply() ? 'auto' : 'manual')) === 'manual';
  return {
    ok: true,
    pendingApproval: pending,
    applied: placedCount + (zooms.length ? 1 : 0),
    createdItems: created.map((it) => ({ itemId: it.id, track: ctx.getState().tracks?.[it.track]?.name ?? it.track, fromFrame: it.startFrame, durationInFrames: it.durationInFrames, name: it.name })),
    zooms: zooms.length,
    ...(problems.length ? { skipped: problems } : {}),
    descriptionCredits: credits.descriptionCredits ?? [],
    note: `${pending
      ? 'PROPOSED, NOT YET APPLIED: tell the user to review and accept the proposal; nothing is on their timeline until then. Once accepted, a single undo reverts the whole plan.'
      : 'Applied as one change: a single undo reverts the whole plan.'} Original media files are referenced, not modified. Paste descriptionCredits into the video description (CC BY).`,
  };
}

export function execCommentaryEditTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  return execCommentaryEditToolWith(name, args, ctx, { http: defaultHttp });
}

export async function execCommentaryEditToolWith(name: string, args: Args, ctx: AgentContext, deps: CommentaryDeps): Promise<unknown> {
  if (name !== 'commentary_edit') return { error: `unknown tool ${name}` };
  switch (args.action) {
    case 'roles': return execRoles(args, ctx);
    case 'assemble': return execAssemble(args, ctx);
    case 'align_script': return execAlignScript(args, ctx);
    case 'plan': return execPlan(args, ctx, deps);
    case 'apply': return execApply(args, ctx, deps);
    default: return { error: 'action must be roles, assemble, align_script, plan or apply' };
  }
}

