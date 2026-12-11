// 素材清理纯逻辑检查:引用做差、级联删的独占判定语义(经内存态 projectStore 走真流程)。
// 跑法:npx tsx src/persist/mediaCleanup.check.ts(已挂 verify:persist,随 pretest 执行)。
import assert from 'node:assert/strict';
import {
  asrCacheStem,
  cleanupCandidatesOf,
  collectAllUploadRefs,
  discardUnreferencedUpload,
  orphanAsrCachesFor,
  orphanDocIdsToPurge,
  unreferencedOf,
} from './mediaCleanup';
import { createProject, listProjectDocIds, purgeProject } from './projectStore';
import { kvGet, kvSet } from './sharedKv';
import { listVersions, saveVersion } from './versionStore';
import type { ProjectDoc } from '../editor/types';

// ── unreferencedOf:盘面 − 引用 ──────────────────────────────────────────
{
  const files = [
    { name: 'a.mp4', bytes: 10, mtimeMs: 1 },
    { name: '李白_01_开篇.mp3', bytes: 20, mtimeMs: 2 },
    { name: 'kept.png', bytes: 30, mtimeMs: 3 },
  ];
  const refs = new Set(['/media/uploads/kept.png']);
  const orphans = unreferencedOf(files, refs);
  assert.deepEqual(orphans.map((f) => f.name), ['a.mp4', '李白_01_开篇.mp3'], '引用的不进无主清单(中文名照常)');
  console.log('unreferencedOf: OK');
}

// ── orphanDocIdsToPurge:索引健康守卫 ────────────────────────────────────
{
  assert.deepEqual(orphanDocIdsToPurge(new Set(['a']), ['a', 'b']), ['b'], '不在索引中的文档是孤儿');
  assert.deepEqual(orphanDocIdsToPurge(new Set(['a']), ['a']), [], '索引齐全时无孤儿');
  assert.deepEqual(orphanDocIdsToPurge(new Set(), []), [], '空库无事发生');
  assert.deepEqual(orphanDocIdsToPurge(new Set(), ['a', 'b']), [],
    '索引为空但文档存在 = 索引丢失/不可读,禁止把全部工程当孤儿清除');
  console.log('orphanDocIdsToPurge: OK');
}

// ── 引用并集 + 独占判定(内存态 projectStore) ────────────────────────────
{
  const doc = (src: string): ProjectDoc => ({
    version: 3,
    assets: [{ id: 'a1', name: 'x', kind: 'video', src, durationInFrames: 30 }],
    mediaFolders: [],
    timelines: [{ id: 'tl1', name: '序列 1', fps: 30, width: 1920, height: 1080, selectedId: null, items: [] } as never],
    activeTimelineId: 'tl1',
  } as never);
  const shared = '/media/uploads/shared.mp4';
  const solo = '/media/uploads/solo.mp4';
  const p1 = await createProject('甲', doc(shared));
  const p2 = await createProject('乙', doc(shared));
  const p3 = await createProject('丙', doc(solo));

  let refs = await collectAllUploadRefs();
  assert.ok(refs.has(shared) && refs.has(solo), '并集含全部引用');

  // 排除 p3 后 solo 无人引用 → 级联删应删;shared 因 p2 仍在 → 保
  refs = await collectAllUploadRefs(p3.id);
  assert.ok(!refs.has(solo) && refs.has(shared), '排除自身后:独占的裸奔,共享的仍被护住');

  // 删掉 p1 后 shared 仍被 p2 引用
  await purgeProject(p1.id);
  refs = await collectAllUploadRefs();
  assert.ok(refs.has(shared), '复制体在,共享素材引用不丢');

  for (const m of [p2, p3]) await purgeProject(m.id);
  assert.equal((await listProjectDocIds()).length, 0, 'purge 后文档清零');
  console.log('collectAllUploadRefs/级联语义: OK');
}

// Snapshots that this build cannot display still own their uploaded media.
{
  const doc: ProjectDoc = {
    version: 3, assets: [], mediaFolders: [],
    timelines: [{ id: 'tl1', name: 'sequence', fps: 30, width: 1920, height: 1080, selectedId: null, items: [] } as never],
    activeTimelineId: 'tl1',
  } as never;
  const project = await createProject('snapshot cleanup safety', doc);
  const futureSrc = '/media/uploads/future-snapshot-only.mp4';
  const snapshots = [{ id: 'future', name: 'newer build', createdAt: 1,
    doc: { ...doc, version: 99, assets: [{ src: futureSrc }] } }];
  await kvSet(`versions:${project.id}`, snapshots);
  assert.deepEqual(await listVersions(project.id), [], 'future versions stay hidden from the display list');
  const spacedSrc = '/media/uploads/readable snapshot only.mp4';
  await saveVersion(project.id, 'readable snapshot', { ...doc, assets: [{ id: 'space', name: 'spaced', kind: 'video', src: spacedSrc, durationInFrames: 30 }] });
  const storedBefore = await kvGet(`versions:${project.id}`);
  const refs = await collectAllUploadRefs();
  assert.ok(refs.has(spacedSrc), 'readable snapshots retain their complete media paths');
  assert.ok(refs.has(futureSrc), 'cleanup protects media owned only by an unreadable snapshot');
  assert.deepEqual(unreferencedOf([{ name: 'future-snapshot-only.mp4', bytes: 1, mtimeMs: 1 }], refs), []);
  assert.deepEqual(await kvGet(`versions:${project.id}`), storedBefore, 'reference collection preserves snapshot bytes');
  assert.ok(!(await collectAllUploadRefs(project.id)).has(futureSrc), 'excluded projects exclude their snapshots too');
  await purgeProject(project.id);
}
// ── Priority 4: ASR caches and duplicate uploads ───────────────────────────
{
  assert.equal(asrCacheStem('31f8.asr.ogg'), '31f8');
  assert.equal(asrCacheStem('voice.asr.wav'), 'voice');
  assert.equal(asrCacheStem('voice.mp3'), null, 'originals are never treated as caches');
  const files = [
    { name: 'live.mp4', bytes: 1, mtimeMs: 1 },
    { name: 'live.asr.ogg', bytes: 1, mtimeMs: 1 },
    { name: 'gone.asr.ogg', bytes: 1, mtimeMs: 1 },
    { name: 'stray.mp4', bytes: 1, mtimeMs: 1 },
  ];
  const refs = new Set(['/media/uploads/live.mp4']);
  assert.deepEqual(cleanupCandidatesOf(files, refs).map((f) => f.name), ['gone.asr.ogg', 'stray.mp4'],
    'a live ASR cache is not offered for deletion; orphan caches and stray uploads still are');
  assert.deepEqual(orphanAsrCachesFor(['/media/uploads/gone.mp4'], files, refs), ['gone.asr.ogg'],
    'cascade delete removes the deleted source\'s ASR cache');
  assert.deepEqual(orphanAsrCachesFor(['/media/uploads/live.mov'], files, refs), [],
    'a cache whose stem another live source still uses is kept');

  const deleted: string[] = [];
  const deps = (referenced: string[]) => ({
    collectRefs: async () => new Set(referenced),
    deleteFile: async (name: string) => { deleted.push(name); return true; },
  });
  assert.equal(await discardUnreferencedUpload('/media/uploads/dup.mp4', deps([])), true);
  assert.deepEqual(deleted, ['dup.mp4']);
  assert.equal(await discardUnreferencedUpload('/media/uploads/used.mp4', deps(['/media/uploads/used.mp4'])), false,
    'a file any project or version references is kept');
  assert.equal(await discardUnreferencedUpload('/elsewhere/x.mp4', deps([])), false, 'only upload-dir files');
  assert.equal(await discardUnreferencedUpload('/media/uploads/a.mp4', {
    collectRefs: async () => { throw new Error('store offline'); },
    deleteFile: async () => { throw new Error('must not delete'); },
  }), false, 'uncertainty keeps the file');
  assert.deepEqual(deleted, ['dup.mp4']);
  console.log('Priority 4 ASR cache / duplicate upload cleanup: OK');
}
console.log('\nmediaCleanup.check: ALL PASSED');
