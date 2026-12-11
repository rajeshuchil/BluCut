// Where the local asset library lives, and making sure it is safe to use.
//
// Resolution order (first usable wins):
//   1. OPENCUT_LIBRARY_PATH (explicit override; persisted for future runs)
//   2. libraryPath saved in the config file
//   3. preferredPath saved in the config file (default: the user's D: drive)
//   4. $HOME/OpenChatCut-Library (fallback; never makes the run fail)
// A candidate on removable storage (/media, /mnt, /run/media) is only used when
// its drive is actually mounted: otherwise mkdir would silently create the
// library on the root filesystem under the empty mount point. No candidate may
// sit inside a Git working tree, so code updates can never touch the media.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { LIBRARY_CATEGORIES } from '../../shared/asset-library/types.ts';

export const LIBRARY_PATH_ENV = 'OPENCUT_LIBRARY_PATH';
export const LIBRARY_CONFIG_ENV = 'OPENCUT_LIBRARY_CONFIG';
export const LIBRARY_PREFERRED_ENV = 'OPENCUT_LIBRARY_PREFERRED';

export interface LibraryLocationConfig {
  readonly version: 1;
  readonly libraryPath?: string;
  readonly preferredPath?: string;
  readonly updatedAt: string;
}

export interface LibraryLocationDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly username: string;
  /** Mount points from /proc/mounts (Linux); undefined when unknown. */
  readonly mountPoints: () => readonly string[] | undefined;
}

export interface CandidateCheck {
  readonly path: string;
  readonly usable: boolean;
  readonly reason?: string;
}

export interface LibraryLocation {
  readonly root: string;
  readonly source: 'env' | 'config' | 'preferred' | 'fallback';
  readonly usingFallback: boolean;
  readonly preferredPath: string;
  readonly checks: readonly CandidateCheck[];
  readonly configPath: string;
}

function decodeMountPath(value: string): string {
  return value.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\134/g, '\\');
}

export function linuxMountPoints(): readonly string[] | undefined {
  try {
    return readFileSync('/proc/mounts', 'utf8')
      .split('\n')
      .map((line) => line.split(' ')[1])
      .filter((value): value is string => Boolean(value))
      .map(decodeMountPath);
  } catch {
    return undefined;
  }
}

export function defaultDeps(): LibraryLocationDeps {
  return {
    env: process.env,
    homeDir: homedir(),
    username: (() => {
      try {
        return userInfo().username;
      } catch {
        return '';
      }
    })(),
    mountPoints: linuxMountPoints,
  };
}

export function configPathFor(deps: LibraryLocationDeps): string {
  const override = deps.env[LIBRARY_CONFIG_ENV]?.trim();
  return override && isAbsolute(override) ? override : join(deps.homeDir, '.openchatcut', 'asset-library.json');
}

export function readLocationConfig(path: string): LibraryLocationConfig | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LibraryLocationConfig>;
    if (parsed?.version !== 1) return null;
    return {
      version: 1,
      ...(typeof parsed.libraryPath === 'string' && isAbsolute(parsed.libraryPath) ? { libraryPath: parsed.libraryPath } : {}),
      ...(typeof parsed.preferredPath === 'string' && isAbsolute(parsed.preferredPath) ? { preferredPath: parsed.preferredPath } : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeLocationConfig(path: string, config: LibraryLocationConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function defaultPreferredPath(deps: LibraryLocationDeps): string {
  const override = deps.env[LIBRARY_PREFERRED_ENV]?.trim();
  if (override && isAbsolute(override)) return resolve(override);
  return deps.username ? `/media/${deps.username}/D/OpenChatCut-Library` : join(deps.homeDir, 'OpenChatCut-Library');
}

export function fallbackPath(deps: LibraryLocationDeps): string {
  return join(deps.homeDir, 'OpenChatCut-Library');
}

/** /media/<user>/<drive>, /run/media/<user>/<drive> or /mnt/<drive> for removable paths. */
export function removableMountRoot(path: string): string | null {
  const parts = resolve(path).split(sep).filter(Boolean);
  if (parts[0] === 'media' && parts.length >= 3) return `/${parts.slice(0, 3).join('/')}`;
  if (parts[0] === 'run' && parts[1] === 'media' && parts.length >= 4) return `/${parts.slice(0, 4).join('/')}`;
  if (parts[0] === 'mnt' && parts.length >= 2) return `/${parts.slice(0, 2).join('/')}`;
  return null;
}

/** The enclosing Git working tree of a path, if any (checks the path and its ancestors). */
export function enclosingGitRoot(path: string): string | null {
  let current = resolve(path);
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function nearestExistingAncestor(path: string): string {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/** Can this candidate host the library right now? Never creates anything. */
export function checkCandidate(path: string, deps: LibraryLocationDeps): CandidateCheck {
  if (!isAbsolute(path)) return { path, usable: false, reason: 'path is not absolute' };
  const target = resolve(path);
  const gitRoot = enclosingGitRoot(target);
  if (gitRoot) return { path: target, usable: false, reason: `inside the Git working tree ${gitRoot}` };
  const mountRoot = removableMountRoot(target);
  if (mountRoot) {
    const mounts = deps.mountPoints();
    if (mounts && !mounts.includes(mountRoot)) {
      return { path: target, usable: false, reason: `drive ${mountRoot} is not mounted` };
    }
    if (!existsSync(mountRoot)) return { path: target, usable: false, reason: `drive ${mountRoot} does not exist` };
  }
  const anchor = nearestExistingAncestor(target);
  try {
    if (!statSync(anchor).isDirectory()) return { path: target, usable: false, reason: `${anchor} is not a directory` };
    accessSync(anchor, constants.W_OK);
  } catch {
    return { path: target, usable: false, reason: `${anchor} is not writable` };
  }
  return { path: target, usable: true };
}

/** Create the folder layout and prove the root is writable with a probe file. */
export function ensureLibraryLayout(root: string): void {
  const folders = [
    'Incoming/Main-Footage', 'Incoming/Voiceovers', 'Incoming/B-Roll', 'Incoming/Facecam',
    ...Object.values(LIBRARY_CATEGORIES).map((category) => category.folder),
    'Audio/Funny-Sounds', 'Visual-Assets/Backgrounds', 'Visual-Assets/Images',
    'Metadata/attribution', 'Metadata/thumbs', 'Quarantine', 'Exports',
  ];
  for (const folder of folders) mkdirSync(join(root, folder), { recursive: true });
  const probe = join(root, 'Metadata', `.write-probe-${process.pid}`);
  writeFileSync(probe, 'ok');
  rmSync(probe, { force: true });
}

/**
 * Resolve, create and (when appropriate) persist the library location.
 * Never throws because a drive is missing: the fallback is always tried.
 */
export function resolveLibraryLocation(deps: LibraryLocationDeps = defaultDeps()): LibraryLocation {
  const configPath = configPathFor(deps);
  const config = readLocationConfig(configPath);
  const preferredPath = config?.preferredPath ?? defaultPreferredPath(deps);
  const envPath = deps.env[LIBRARY_PATH_ENV]?.trim();
  const candidates: Array<{ path: string; source: LibraryLocation['source'] }> = [];
  if (envPath) candidates.push({ path: resolve(envPath), source: 'env' });
  if (config?.libraryPath) candidates.push({ path: config.libraryPath, source: 'config' });
  candidates.push({ path: preferredPath, source: 'preferred' });
  candidates.push({ path: fallbackPath(deps), source: 'fallback' });

  const checks: CandidateCheck[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    const check = checkCandidate(candidate.path, deps);
    checks.push(check);
    if (!check.usable) continue;
    try {
      ensureLibraryLayout(check.path);
    } catch (error) {
      checks[checks.length - 1] = { ...check, usable: false, reason: `cannot create library: ${(error as Error).message}` };
      continue;
    }
    // Persist an explicit or newly chosen primary location. A fallback is
    // never persisted as the library path: when the drive comes back, the
    // next run must use it again instead of the temporary fallback.
    const persistPath = candidate.source === 'fallback' ? config?.libraryPath : check.path;
    if (!config || config.libraryPath !== persistPath || config.preferredPath !== preferredPath) {
      writeLocationConfig(configPath, {
        version: 1,
        ...(persistPath ? { libraryPath: persistPath } : {}),
        preferredPath,
        updatedAt: new Date().toISOString(),
      });
    }
    return {
      root: check.path,
      source: candidate.source,
      usingFallback: candidate.source === 'fallback',
      preferredPath,
      checks,
      configPath,
    };
  }
  throw new Error(`no usable asset-library location: ${checks.map((c) => `${c.path} (${c.reason})`).join('; ')}`);
}
