// Devanagari → Roman-script Hinglish, word by word, fully local (no API).
//
// Used for Hindi/Hinglish voiceover transcripts: Whisper with language "hi"
// writes Hindi (and many English loanwords) in Devanagari, while Hinglish
// creators read and caption in Roman script. Each source word maps to exactly
// one output word, so word timing is never touched; callers store the result
// as a text-only transcript variant keyed by source word index.
//
// This changes SCRIPT only. It never translates or rewrites wording. Latin
// text, digits and punctuation pass through unchanged.
//
// Method: a dictionary of very common Hinglish spellings, then a rule-based
// transliteration with Hindi schwa deletion (word-final, and medial in the
// VC_CV context). Output is the casual spelling Hinglish viewers expect
// (ā→a, ī→i, ū→u), not a scholarly romanisation.

const DEVANAGARI = /[ऀ-ॿ]/;

/** Common words where the casual Hinglish spelling differs from the rules. */
const COMMON: Readonly<Record<string, string>> = {
  'है': 'hai', 'हैं': 'hain', 'में': 'mein', 'मैं': 'main', 'नहीं': 'nahi', 'नही': 'nahi', 'क्या': 'kya',
  'भाई': 'bhai', 'यार': 'yaar', 'और': 'aur', 'तो': 'toh', 'के': 'ke', 'का': 'ka', 'की': 'ki', 'को': 'ko',
  'से': 'se', 'ये': 'ye', 'यह': 'yeh', 'वो': 'woh', 'वह': 'woh', 'कि': 'ki', 'हो': 'ho', 'था': 'tha',
  'थी': 'thi', 'थे': 'the', 'हम': 'hum', 'तुम': 'tum', 'आप': 'aap', 'अब': 'ab', 'बस': 'bas',
  'मतलब': 'matlab', 'बहुत': 'bahut', 'अच्छा': 'accha', 'ठीक': 'theek', 'क्यों': 'kyun', 'कैसे': 'kaise',
  'कैसा': 'kaisa', 'कौन': 'kaun', 'कहाँ': 'kahan', 'कहां': 'kahan', 'जब': 'jab', 'तब': 'tab',
  'लेकिन': 'lekin', 'पर': 'par', 'फिर': 'phir', 'भी': 'bhi', 'ही': 'hi', 'एक': 'ek', 'दो': 'do',
  'गया': 'gaya', 'गई': 'gayi', 'गए': 'gaye', 'रहा': 'raha', 'रही': 'rahi', 'रहे': 'rahe', 'कर': 'kar',
  'करो': 'karo', 'करना': 'karna', 'किया': 'kiya', 'दिया': 'diya', 'लिया': 'liya', 'आया': 'aaya',
  'चलो': 'chalo', 'देखो': 'dekho', 'सुनो': 'suno', 'अरे': 'arey', 'अबे': 'abey', 'वाह': 'waah',
  'हाँ': 'haan', 'हां': 'haan', 'ना': 'na', 'न': 'na', 'मेरा': 'mera', 'मेरी': 'meri', 'मेरे': 'mere',
  'तेरा': 'tera', 'तेरी': 'teri', 'तेरे': 'tere', 'उसका': 'uska', 'इसका': 'iska', 'सब': 'sab',
  'कुछ': 'kuch', 'सच': 'sach', 'मज़ा': 'maza', 'मजा': 'maza', 'गेम': 'game', 'वीडियो': 'video',
  'ओके': 'okay', 'सॉरी': 'sorry', 'प्लीज़': 'please', 'प्लीज': 'please', 'लेवल': 'level',
};

// Independent vowels.
const VOWELS: Readonly<Record<string, string>> = {
  'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai',
  'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e',
};
// Dependent vowel signs (matras).
const MATRAS: Readonly<Record<string, string>> = {
  'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au',
  'ॉ': 'o', 'ॅ': 'e',
};
const CONSONANTS: Readonly<Record<string, string>> = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n', 'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n', 'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm', 'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh',
  'ष': 'sh', 'स': 's', 'ह': 'h', 'ळ': 'l',
  // Precomposed nukta forms.
  'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'd', 'ढ़': 'rh', 'फ़': 'f', 'य़': 'y',
};
const NUKTA_FORMS: Readonly<Record<string, string>> = { 'क': 'q', 'ख': 'kh', 'ग': 'gh', 'ज': 'z', 'ड': 'd', 'ढ': 'rh', 'फ': 'f' };
const VIRAMA = '्';
const NUKTA = '़';
const ANUSVARA = 'ं';
const CHANDRABINDU = 'ँ';
const VISARGA = 'ः';
const DIGITS = '०१२३४५६७८९';

interface Syllable {
  consonant: string; // '' for an independent vowel
  vowel: string;     // '' when killed by virama
  inherent: boolean; // vowel is the implicit schwa
  nasal: boolean;
}

function syllables(word: string): Syllable[] | null {
  const chars = [...word.normalize('NFC')];
  const out: Syllable[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (VOWELS[ch] !== undefined) {
      out.push({ consonant: '', vowel: VOWELS[ch]!, inherent: false, nasal: false });
      continue;
    }
    if (CONSONANTS[ch] !== undefined) {
      let consonant = CONSONANTS[ch]!;
      if (chars[i + 1] === NUKTA) {
        consonant = NUKTA_FORMS[ch] ?? consonant;
        i += 1;
      }
      const next = chars[i + 1];
      if (next === VIRAMA) {
        out.push({ consonant, vowel: '', inherent: false, nasal: false });
        i += 1;
      } else if (next !== undefined && MATRAS[next] !== undefined) {
        out.push({ consonant, vowel: MATRAS[next]!, inherent: false, nasal: false });
        i += 1;
      } else {
        out.push({ consonant, vowel: 'a', inherent: true, nasal: false });
      }
      continue;
    }
    if (MATRAS[ch] !== undefined) {
      // Stray vowel sign with no consonant before it (ASR noise such as इॉ):
      // read it as a plain vowel instead of leaving Devanagari behind.
      out.push({ consonant: '', vowel: MATRAS[ch]!, inherent: false, nasal: false });
      continue;
    }
    if (ch === ANUSVARA || ch === CHANDRABINDU) {
      const last = out.at(-1);
      if (!last) return null;
      last.nasal = true;
      continue;
    }
    if (ch === VISARGA) {
      out.push({ consonant: 'h', vowel: '', inherent: false, nasal: false });
      continue;
    }
    if (ch === NUKTA || ch === '‌' || ch === '‍') continue;
    return null; // not a pure Devanagari word
  }
  return out;
}

/** Hindi schwa deletion: word-final, and medial VC_CV (scanned right to left). */
function deleteSchwas(parts: Syllable[]): void {
  const last = parts.at(-1);
  if (parts.length > 1 && last?.inherent && !last.nasal) {
    last.vowel = '';
    last.inherent = false;
  }
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    const here = parts[i]!;
    const prev = parts[i - 1]!;
    const next = parts[i + 1]!;
    if (!here.inherent || here.nasal || !here.consonant) continue;
    // A nasal coda on the previous syllable would make a 3-consonant cluster (zindagi, not zindgi).
    const prevHasVowel = prev.vowel !== '' && !prev.nasal;
    const nextIsConsonantWithVowel = next.consonant !== '' && next.vowel !== '';
    if (prevHasVowel && nextIsConsonantWithVowel) {
      here.vowel = '';
      here.inherent = false;
    }
  }
}

function render(parts: Syllable[]): string {
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    out += part.consonant + part.vowel;
    if (part.nasal) {
      const next = parts[i + 1]?.consonant ?? '';
      out += /^[pbm]/.test(next) ? 'm' : 'n';
    }
  }
  return out;
}

function transliterateCore(core: string): string {
  const common = COMMON[core.normalize('NFC')];
  if (common) return common;
  const parts = syllables(core);
  if (!parts || !parts.length) return core;
  deleteSchwas(parts);
  return render(parts);
}

/**
 * Transliterate one transcript word. Leading/trailing punctuation is kept; the
 * Devanagari danda becomes a full stop. Non-Devanagari words are returned as is.
 */
export function transliterateWord(word: string): string {
  if (!DEVANAGARI.test(word)) return word;
  const match = /^([^ऀ-ॿ]*)([ऀ-ॿ‌‍]+)([^ऀ-ॿ]*)$/.exec(word);
  if (!match) {
    // Mixed scripts inside one token: transliterate Devanagari runs in place.
    return word.replace(/[ऀ-ॿ‌‍]+/g, (run) => transliterateWord(run));
  }
  const [, lead = '', core = '', trail = ''] = match;
  const digitsAndDanda = (text: string): string => text
    .replace(/[०-९]/g, (d) => String(DIGITS.indexOf(d)))
    .replace(/॥|।/g, '.');
  if (/^[०-९।॥]+$/.test(core)) return lead + digitsAndDanda(core) + trail;
  const coreText = core.replace(/[।॥]+$/, '');
  const dandas = core.slice(coreText.length);
  return lead + transliterateCore(coreText) + digitsAndDanda(dandas) + trail;
}

export function hasDevanagari(text: string): boolean {
  return DEVANAGARI.test(text);
}
