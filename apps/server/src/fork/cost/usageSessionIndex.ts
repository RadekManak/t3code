import type { UsageRecord } from "@t3tools/provider-core/server/usage";

/**
 * The Usage page's per-request records, grouped by provider session, as its scans read them.
 * A thread's attempts name their provider session, so this prices a thread with the same records,
 * context tiers, cache split, and overrides as the Usage page. Module scope keeps it out of the
 * server's layer graph; UsageService feeds it from every scan.
 */

interface ScannedFiles {
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly records: readonly UsageRecord[];
  }> | null;
}

const recordsByPath = new Map<string, readonly UsageRecord[]>();
// The scan's own array per file, so an unchanged file is skipped without filtering it again.
const scannedByPath = new Map<string, readonly UsageRecord[]>();
const pathsBySession = new Map<string, Set<string>>();
const versionBySession = new Map<string, number>();
// The first session seen with a request owns it; Claude copies requests into resumed and forked
// transcripts, and the Usage page also counts only the first copy.
const ownerByKey = new Map<string, string>();
let correct: (record: UsageRecord) => UsageRecord = (record) => record;
let version = 0;
let sinceMs = 0;

function indexFile(path: string, records: readonly UsageRecord[]): void {
  for (const record of records) {
    if (record.sessionId.length === 0) continue;
    if (record.dedupeKey !== null && !ownerByKey.has(record.dedupeKey)) {
      ownerByKey.set(record.dedupeKey, record.sessionId);
    }
    let paths = pathsBySession.get(record.sessionId);
    if (paths === undefined) {
      paths = new Set();
      pathsBySession.set(record.sessionId, paths);
    }
    paths.add(path);
    versionBySession.set(record.sessionId, version);
  }
}

export function observeUsageScan(
  dirs: ReadonlyArray<ScannedFiles>,
  correctRecord: (record: UsageRecord) => UsageRecord,
): void {
  correct = correctRecord;
  for (const dir of dirs) {
    for (const file of dir.files ?? []) {
      if (scannedByPath.get(file.path) === file.records) continue;
      const kept = file.records.filter((record) => record.timestampMs >= sinceMs);
      if (kept.length === 0) continue;
      scannedByPath.set(file.path, file.records);
      recordsByPath.set(file.path, kept);
      version += 1;
      indexFile(file.path, kept);
    }
  }
}

/** Drops requests before `cutoffMs`, so the index holds only the window thread cost scans. */
export function keepUsageSince(cutoffMs: number): void {
  if (cutoffMs <= sinceMs) return;
  sinceMs = cutoffMs;
  version += 1;
  pathsBySession.clear();
  ownerByKey.clear();
  for (const sessionId of versionBySession.keys()) versionBySession.set(sessionId, version);
  for (const [path, records] of recordsByPath) {
    const kept = records.filter((record) => record.timestampMs >= cutoffMs);
    if (kept.length === 0) {
      recordsByPath.delete(path);
      scannedByPath.delete(path);
    } else {
      recordsByPath.set(path, kept);
      indexFile(path, kept);
    }
  }
}

/** Changes whenever a scan adds or changes a request of any of these sessions. */
export function sessionsVersion(sessionIds: Iterable<string>): number {
  let latest = 0;
  for (const sessionId of sessionIds)
    latest = Math.max(latest, versionBySession.get(sessionId) ?? 0);
  return latest;
}

/** A session's requests, each billed message once, with the partial copies of a message merged. */
export function sessionRecords(
  sessionId: string,
  merge: (held: UsageRecord, copy: UsageRecord) => UsageRecord,
): readonly UsageRecord[] {
  const paths = pathsBySession.get(sessionId);
  if (paths === undefined) return [];
  const keyed = new Map<string, UsageRecord>();
  const unkeyed: UsageRecord[] = [];
  for (const path of paths) {
    for (const raw of recordsByPath.get(path) ?? []) {
      if (raw.sessionId !== sessionId) continue;
      const record = correct(raw);
      if (record.dedupeKey === null) {
        unkeyed.push(record);
        continue;
      }
      if (ownerByKey.get(record.dedupeKey) !== sessionId) continue;
      const held = keyed.get(record.dedupeKey);
      keyed.set(record.dedupeKey, held === undefined ? record : merge(held, record));
    }
  }
  return [...keyed.values(), ...unkeyed];
}
