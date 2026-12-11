// commentary_edit + a written voiceover script.
//
// The user may paste the script they recorded from. It is remembered per
// voiceover for this session (later calls can omit it) and aligned against the
// transcript once per (script, transcript) pair: re-planning does not redo the
// alignment, and nothing here transcribes, re-reads media or calls a model.
// The transcript is never modified; the script only adds context.
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { framesToSeconds, type PlanWord } from '../commentary/phrases';
import { alignScript, parseScript, type ScriptAlignment } from '../commentary/script-align';
import { planWords, voiceoverItem, type Args } from './commentary-edit-shared';

const MAX_SCRIPT_CHARS = 60_000;
const MAX_CACHED = 8;
const scripts = new Map<string, string>();
const alignments = new Map<string, ScriptAlignment>();

export type ScriptSource = 'argument' | 'remembered';

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const keyOf = (vo: TimelineItem): string => vo.sourceAssetId ?? vo.id;

/** Test hook: forget remembered scripts and alignments. */
export function resetCommentaryScripts(): void {
  scripts.clear();
  alignments.clear();
  alignmentRuns = 0;
}

let alignmentRuns = 0;
/** Alignment runs performed so far (tests check that re-planning reuses the cache). */
export const alignmentRunCount = (): number => alignmentRuns;

export function resolveScript(raw: unknown, vo: TimelineItem, words: readonly PlanWord[]): { alignment: ScriptAlignment | null; source?: ScriptSource; error?: string } {
  const key = keyOf(vo);
  if (raw !== undefined && raw !== null && typeof raw !== 'string') return { alignment: null, error: 'script must be the script text' };
  if (typeof raw === 'string') {
    if (!raw.trim()) { scripts.delete(key); return { alignment: null }; }
    if (raw.length > MAX_SCRIPT_CHARS) return { alignment: null, error: `script is too long (${raw.length} characters, max ${MAX_SCRIPT_CHARS})` };
    scripts.set(key, raw);
  }
  const text = scripts.get(key);
  if (!text) return { alignment: null };
  const signature = `${key}:${hash(text)}:${words.length}:${hash(words.map((w) => `${w.sourceText}@${w.fromFrame}`).join(' '))}`;
  let alignment = alignments.get(signature);
  if (!alignment) {
    const sections = parseScript(text);
    if (!sections.length) return { alignment: null, error: 'the script has no sentences to align' };
    alignment = alignScript(sections, words);
    alignmentRuns += 1;
    alignments.set(signature, alignment);
    while (alignments.size > MAX_CACHED) alignments.delete(alignments.keys().next().value!);
  }
  return { alignment, source: typeof raw === 'string' ? 'argument' : 'remembered' };
}

export function scriptSummary(alignment: ScriptAlignment, source: ScriptSource | undefined): Record<string, unknown> {
  return {
    used: true,
    source,
    ...alignment.counts,
    transcriptCoverage: alignment.transcriptCoverage,
    note: 'Script used for context only: timing comes from the recording; unspoken script lines got no edit.',
  };
}

export function execAlignScript(args: Args, ctx: AgentContext): unknown {
  const fps = ctx.getState().fps;
  const vo = voiceoverItem(ctx);
  if (!vo) return { error: 'No transcribed voiceover on the timeline. Run commentary_edit assemble and transcribe_track on its track first.' };
  const words = planWords(vo, fps);
  if (!words.length) return { error: 'The voiceover transcript has no playable words.' };
  const { alignment, source, error } = resolveScript(args.script, vo, words);
  if (error) return { error };
  if (!alignment) return { error: 'No script: pass script with the written voiceover text.' };
  const at = (frame: number | undefined): number | undefined => (frame === undefined ? undefined : framesToSeconds(frame, fps));
  return {
    ok: true,
    voiceoverItemId: vo.id,
    ...scriptSummary(alignment, source),
    sections: alignment.sections.slice(0, 150).map((s) => ({
      index: s.index,
      status: s.status,
      coverage: s.coverage,
      ...(s.fromFrame !== undefined ? { from: at(s.fromFrame), to: at(s.toFrame) } : {}),
      text: s.text.slice(0, 160),
      ...(s.directions.length ? { directions: s.directions.map((d) => (d.text ? `${d.kind}: ${d.text}` : d.kind)) } : {}),
    })),
    unscripted: alignment.unscripted.slice(0, 40).map((u) => ({ from: at(u.fromFrame), to: at(u.toFrame), text: u.text })),
    next: 'Tell the user briefly which script lines were not recorded (missing) or changed (paraphrased) and what was ad-libbed; then commentary_edit plan (the script is remembered).',
  };
}
