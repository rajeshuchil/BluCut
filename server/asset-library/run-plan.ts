// Run an acquisition plan: discover candidates per entry, apply duration
// bounds, and acquire (verify → download → register) until each entry has
// what it asked for or its attempt budget is spent. Sequential on purpose:
// one request at a time keeps API usage polite and memory flat.
import { acquireCandidate, type AcquireDeps, type AcquireOutcome } from './acquire.ts';
import { discoverFreesoundAudio, type DiscoveryCandidate } from './sources/openverse.ts';
import { searchCommons } from './sources/wikimedia.ts';
import type { PlanEntry } from './starter-plan.ts';

export interface PlanEntryReport {
  readonly entry: string;
  readonly approved: string[];
  readonly duplicates: string[];
  readonly rejected: Array<{ title: string; reason: string }>;
  readonly errors: string[];
  skippedByDuration: number;
  skippedByTitle: number;
}

export interface RunPlanDeps extends AcquireDeps {
  readonly discover?: (entry: PlanEntry) => Promise<DiscoveryCandidate[]>;
  readonly log?: (line: string) => void;
}

async function defaultDiscover(entry: PlanEntry, deps: RunPlanDeps): Promise<DiscoveryCandidate[]> {
  const pool = Math.min(20, (entry.maxAttempts ?? entry.take + 3) + 4);
  if (entry.source === 'freesound') return discoverFreesoundAudio(entry.query, pool, { fetchImpl: deps.fetchImpl });
  const titles = await searchCommons(entry.query, entry.fileType ?? 'bitmap', pool, { fetchImpl: deps.fetchImpl });
  return titles.map((title) => ({
    provider: 'wikimedia-commons' as const,
    sourceId: title,
    title: title.replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, ''),
    creator: '',
    sourceUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_')).replace(/%3A/g, ':')}`,
    downloadUrl: '',
    claimedLicence: 'unverified',
    tags: [],
  }));
}

export async function runPlan(root: string, plan: readonly PlanEntry[], deps: RunPlanDeps = {}): Promise<PlanEntryReport[]> {
  const log = deps.log ?? (() => undefined);
  const reports: PlanEntryReport[] = [];
  for (const entry of plan) {
    const label = `${entry.category} ← ${entry.source}:"${entry.query}"`;
    const report: PlanEntryReport = { entry: label, approved: [], duplicates: [], rejected: [], errors: [], skippedByDuration: 0, skippedByTitle: 0 };
    reports.push(report);
    let candidates: DiscoveryCandidate[];
    try {
      candidates = await (deps.discover ? deps.discover(entry) : defaultDiscover(entry, deps));
    } catch (error) {
      report.errors.push(`discovery failed: ${(error as Error).message}`);
      log(`✗ ${label}: discovery failed`);
      continue;
    }
    let attempts = 0;
    const titlePattern = entry.titlePattern ? new RegExp(entry.titlePattern, 'i') : null;
    for (const candidate of candidates) {
      if (report.approved.length >= entry.take || attempts >= (entry.maxAttempts ?? entry.take + 3)) break;
      const seconds = candidate.durationSeconds;
      if (seconds !== undefined && ((entry.maxSeconds && seconds > entry.maxSeconds) || (entry.minSeconds && seconds < entry.minSeconds))) {
        report.skippedByDuration += 1;
        continue;
      }
      if (titlePattern && !titlePattern.test(candidate.sourceId) && !titlePattern.test(candidate.title)) {
        report.skippedByTitle += 1;
        continue;
      }
      attempts += 1;
      const outcome: AcquireOutcome = await acquireCandidate(root, candidate, {
        category: entry.category, tags: entry.tags, mood: entry.mood, note: entry.note,
      }, deps);
      if (outcome.status === 'approved') {
        const duration = outcome.record.media.durationSeconds;
        const outOfBounds = duration !== undefined
          && ((entry.maxSeconds && duration > entry.maxSeconds) || (entry.minSeconds && duration < entry.minSeconds));
        report.approved.push(outcome.record.id);
        log(`✓ ${label}: ${outcome.record.id} [${outcome.record.licence.id}]${outOfBounds ? ' (duration outside plan bounds; kept, licence is fine)' : ''}`);
      } else if (outcome.status === 'duplicate') {
        report.duplicates.push(outcome.existingId);
      } else if (outcome.status === 'rejected') {
        report.rejected.push({ title: candidate.title, reason: outcome.reason });
        log(`  rejected "${candidate.title}": ${outcome.reason}`);
      } else {
        report.errors.push(`${candidate.title}: ${outcome.reason}`);
        log(`  error "${candidate.title}": ${outcome.reason}`);
      }
    }
  }
  return reports;
}
