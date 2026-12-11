import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkCandidate,
  linuxMountPoints,
  readLocationConfig,
  removableMountRoot,
  resolveLibraryLocation,
  writeLocationConfig,
  type LibraryLocationDeps,
} from './location.ts';

const scratch = mkdtempSync(join(tmpdir(), 'blucut-library-location-'));
try {
  const home = join(scratch, 'home');
  mkdirSync(home, { recursive: true });
  const configPath = join(scratch, 'config', 'asset-library.json');
  const deps = (env: Record<string, string | undefined>, mounts: readonly string[] | undefined = []): LibraryLocationDeps => ({
    env: { OPENCUT_LIBRARY_CONFIG: configPath, ...env },
    homeDir: home,
    username: 'tester',
    mountPoints: () => mounts,
  });

  // Removable mount roots are recognised; other paths are not removable.
  assert.equal(removableMountRoot('/media/rajesh/D/OpenChatCut-Library'), '/media/rajesh/D');
  assert.equal(removableMountRoot('/run/media/rajesh/USB/lib'), '/run/media/rajesh/USB');
  assert.equal(removableMountRoot('/mnt/data/lib'), '/mnt/data');
  assert.equal(removableMountRoot('/home/rajesh/OpenChatCut-Library'), null);

  // 1. Preferred drive unmounted: fall back to $HOME without failing and
  //    without persisting the fallback as the library path.
  const unmounted = resolveLibraryLocation(deps({ OPENCUT_LIBRARY_PREFERRED: '/media/tester/Z/OpenChatCut-Library' }));
  assert.equal(unmounted.root, join(home, 'OpenChatCut-Library'));
  assert.equal(unmounted.usingFallback, true);
  assert.equal(unmounted.source, 'fallback');
  assert.match(unmounted.checks[0]!.reason ?? '', /not mounted/);
  assert.ok(existsSync(join(unmounted.root, 'Audio', 'Sound-Effects')), 'fallback layout created');
  assert.ok(existsSync(join(unmounted.root, 'Metadata', 'thumbs')));
  const afterFallback = readLocationConfig(configPath);
  assert.equal(afterFallback?.libraryPath, undefined, 'fallback is never persisted as the library path');
  assert.equal(afterFallback?.preferredPath, '/media/tester/Z/OpenChatCut-Library', 'preferred path persisted');
  assert.equal((statSync(configPath).mode & 0o777).toString(8), '600', 'config is private');

  // 2. Preferred path usable: it is selected and persisted.
  const drive = join(scratch, 'drive', 'OpenChatCut-Library');
  rmSync(configPath, { force: true });
  const preferred = resolveLibraryLocation(deps({ OPENCUT_LIBRARY_PREFERRED: drive }));
  assert.equal(preferred.root, drive);
  assert.equal(preferred.source, 'preferred');
  assert.equal(preferred.usingFallback, false);
  assert.equal(readLocationConfig(configPath)?.libraryPath, drive);

  // 3. Persistence: a later run with no env override reuses the saved choice.
  const again = resolveLibraryLocation(deps({}));
  assert.equal(again.root, drive);
  assert.equal(again.source, 'config');

  // 4. OPENCUT_LIBRARY_PATH overrides and is persisted.
  const custom = join(scratch, 'custom-library');
  const viaEnv = resolveLibraryLocation(deps({ OPENCUT_LIBRARY_PATH: custom }));
  assert.equal(viaEnv.root, custom);
  assert.equal(viaEnv.source, 'env');
  assert.equal(readLocationConfig(configPath)?.libraryPath, custom);
  assert.equal(resolveLibraryLocation(deps({})).root, custom, 'env choice persists');

  // 5. A path inside a Git working tree is refused, and the next candidate is used.
  const repo = join(scratch, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const insideRepo = resolveLibraryLocation(deps({ OPENCUT_LIBRARY_PATH: join(repo, 'media-library') }));
  assert.notEqual(insideRepo.root, join(repo, 'media-library'));
  assert.match(insideRepo.checks[0]!.reason ?? '', /Git working tree/);
  assert.equal(existsSync(join(repo, 'media-library')), false, 'nothing is created inside the repository');
  assert.equal(checkCandidate(join(process.cwd(), 'library'), deps({})).usable, false, 'this repository is refused');

  // 6. Saved drive path later unmounted: fallback, and the saved choice survives.
  rmSync(configPath, { force: true });
  const savedDrive = '/media/tester/Z/OpenChatCut-Library';
  resolveLibraryLocation(deps({ OPENCUT_LIBRARY_PREFERRED: savedDrive }));
  writeLocationConfig(configPath, { version: 1, libraryPath: savedDrive, preferredPath: savedDrive, updatedAt: new Date().toISOString() });
  const driveGone = resolveLibraryLocation(deps({}, undefined));
  assert.equal(driveGone.usingFallback, true);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).libraryPath, savedDrive, 'drive choice kept for when it returns');

  // 7. The real preferred drive on this machine, checked without writing.
  const realMounts = linuxMountPoints();
  if (realMounts?.includes('/media/rajesh/D')) {
    const real = checkCandidate('/media/rajesh/D/OpenChatCut-Library', { ...deps({}), username: 'rajesh', mountPoints: () => realMounts });
    assert.equal(real.usable, true, `D: drive candidate: ${real.reason ?? 'ok'}`);
    console.log('location.verify: /media/rajesh/D is mounted and writable');
  } else {
    console.log('location.verify: /media/rajesh/D not mounted here; real-drive check skipped');
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log('location.verify: preferred, fallback, env override, persistence and Git-tree refusal all behave');
