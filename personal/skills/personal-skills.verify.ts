// Personal skills (personal/skills/*): checks that they load the way the app
// loads ~/.openchatcut/skills, are declared native (no foreign-service
// adaptation block), and that every tool they tell the agent to call exists
// in the generated tool catalog, so a skill can never send the agent to an
// invented tool or effect.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverSkillFiles } from '../../server/skills-files.ts';
import { parseSkillFrontmatter } from '../../src/agent/skills/skill-frontmatter.ts';
import { skillDependencyPrompt } from '../../src/agent/skills/skill-deps.ts';
import type { CapabilityKey } from '../../src/agent/capabilities.ts';

const root = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(root, '../../assets/agent/openchatcut-tool-schemas.json'), 'utf8')) as {
  edit: Array<{ name: string; input_schema?: { properties?: Record<string, { enum?: string[] }> } }>;
};
const tools = new Map(catalog.edit.map((tool) => [tool.name, tool]));

const BASE = 'hindi-commentary-comedy-editor';
const PRESET = 'rajesh-longform-commentary-editor';
const capsOff = Object.fromEntries(
  ['image', 'voice', 'video', 'music', 'sound', 'stock', 'transcription', 'sandbox', 'web'].map((k) => [k, false]),
) as Record<CapabilityKey, boolean>;

const found = await discoverSkillFiles(root);
const bySlug = new Map(found.map((skill) => [skill.slug, skill]));
for (const slug of [BASE, PRESET]) {
  const skill = bySlug.get(slug);
  assert.ok(skill, `${slug} must be discoverable as ~/.openchatcut/skills/${slug}/SKILL.md`);
  const front = parseSkillFrontmatter(skill.body);
  assert.equal(front.name, slug, `${slug}: frontmatter name must equal the folder slug`);
  assert.equal(front.environment, 'openchatcut', `${slug}: must declare environment: openchatcut`);
  assert.ok(front.description.length > 40, `${slug}: needs a real description`);

  // Same input systemPrompt.creativeModePrompt builds for a selected custom skill.
  const definition = {
    id: slug, slug, name: slug, nameZh: slug, description: skill.description, summary: skill.description,
    scenarios: [], body: skill.body, files: Object.keys(skill.fileContents), fileContents: skill.fileContents, source: 'custom' as const,
  };
  const text = [definition.description, definition.body, ...Object.values(skill.fileContents)].join('\n');
  assert.equal(skillDependencyPrompt(definition, text, capsOff), '', `${slug}: no foreign-service adaptation block`);

  // Every snake_case identifier the skill puts at the start of a code span must be a real tool.
  const called = [...front.body.matchAll(/`([a-z]+(?:_[a-z]+)+)\b/g)].map((m) => m[1]!);
  assert.ok(called.length > 0, `${slug}: expected tool references`);
  for (const name of new Set(called)) assert.ok(tools.has(name), `${slug}: references unknown tool ${name}`);

  // commentary_edit actions named in the skill must exist in its schema.
  const actions = new Set(tools.get('commentary_edit')!.input_schema!.properties!.action!.enum!);
  for (const m of front.body.matchAll(/commentary_edit\s*\{?\s*action:\s*"([a-z_]+)"/g)) {
    assert.ok(actions.has(m[1]!), `${slug}: unknown commentary_edit action ${m[1]}`);
  }
  // Library categories named in search calls must be real categories.
  const categories = new Set(tools.get('search_library_assets')!.input_schema!.properties!.category!.enum!);
  for (const m of front.body.matchAll(/search_library_assets\s*\{category:\s*"([a-z-]+)"/g)) {
    assert.ok(categories.has(m[1]!), `${slug}: unknown library category ${m[1]}`);
  }
}

// The preset chains to the base by slug; the base points back. Both stay distinct skills.
const preset = bySlug.get(PRESET)!.body;
const base = bySlug.get(BASE)!.body;
assert.ok(preset.includes(`load_skill name="${BASE}"`), 'preset must load the base workflow');
assert.ok(base.includes(`load_skill name="${PRESET}"`), 'base must point at the long-form preset');
// A single SKILL.md, small enough to load in one load_skill result for a small-context model.
assert.ok(preset.length < 16_000, `preset SKILL.md is ${preset.length} chars; keep it concise`);

console.log(`personal-skills.verify: ${found.length} personal skills load, native, tool references valid OK`);
