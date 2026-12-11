import assert from 'node:assert/strict';
import { hasDevanagari, transliterateWord } from './transliterate.ts';

const cases: Array<[string, string]> = [
  // dictionary words
  ['क्या', 'kya'], ['भाई', 'bhai'], ['नहीं', 'nahi'], ['है', 'hai'], ['यार', 'yaar'], ['गेम', 'game'],
  // rule-based with schwa deletion
  ['कमल', 'kamal'], ['समझना', 'samajhna'], ['गलती', 'galti'], ['जीत', 'jit'], ['पागल', 'pagal'],
  ['खतम', 'khatam'], ['बोलना', 'bolna'], ['ज़िंदगी', 'zindagi'], ['मज़ाक', 'mazak'],
  // punctuation, digits and Latin pass through
  ['भाई,', 'bhai,'], ['क्या?', 'kya?'], ['बस।', 'bas.'], ['२०२४', '2024'], ['GG', 'GG'], ['bro!', 'bro!'], ['इॉब', 'iob'],
];
for (const [input, expected] of cases) assert.equal(transliterateWord(input), expected, `${input} → ${expected}`);
assert.equal(hasDevanagari('bhai क्या'), true);
assert.equal(hasDevanagari('bhai kya'), false);
// Exactly one output token per input token: no spaces introduced.
for (const [input] of cases) assert.ok(!/\s/.test(transliterateWord(input)), `${input} stays one word`);

console.log(`transliterate.verify: ${cases.length} Devanagari/Hinglish cases, one word in → one word out`);
