// manage_transcript transliterate_roman: local Devanagari → Roman-script
// Hinglish, one word for one word. Stored as a text-only variant (the same
// shape captions already display); the source transcript and every word's
// timing stay exactly as they were. No network, no model.
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { createVariant, findVariantByLang, upsertVariant } from '../../transcript/variants';
import { hasDevanagari, transliterateWord } from '../../../shared/hinglish/transliterate';

export const HINGLISH_ROMAN_LANG = 'Hinglish (Roman)';

export function transliterateRoman(it: TimelineItem, force: boolean, ctx: AgentContext): unknown {
  const action = 'transliterate_roman';
  const transcript = it.transcript ?? [];
  const existing = findVariantByLang(it.variants, HINGLISH_ROMAN_LANG, 'translation');
  if (existing && !force) {
    return { ok: true, action, itemId: it.id, variantId: existing.id, lang: existing.lang, words: existing.words.length, reused: true };
  }
  const words = transcript.map((w, i) => ({ i, text: transliterateWord(w.text) }));
  const converted = transcript.filter((w) => hasDevanagari(w.text)).length;
  if (!converted) {
    return { ok: true, action, itemId: it.id, converted: 0, note: 'The transcript has no Devanagari words; it is already in Roman script, so no variant was created.' };
  }
  const variant = createVariant({ lang: HINGLISH_ROMAN_LANG, kind: 'translation', label: 'Hinglish (Roman script)', words, id: existing?.id });
  ctx.commands.setItemVariants(it.id, upsertVariant(it.variants, variant));
  return {
    ok: true, action, itemId: it.id, variantId: variant.id, lang: variant.lang, words: words.length, converted,
    sample: words.slice(0, 24).map((w) => w.text).join(' '),
    note: 'Script conversion only: the original transcript is unchanged and every word keeps its timestamps.',
  };
}
