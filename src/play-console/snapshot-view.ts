import { SnapshotKind, SnapshotRow } from './sync/snapshot.repo';

/** What every staff Play read carries next to its data. */
export interface Envelope<T = unknown> {
  data: T | null;
  fetchedAt: string | null;
  /** True when the data is older than STALE_AFTER_MS (a missed nightly slot), or the last sync failed. */
  stale: boolean;
  error: 'permission' | 'unavailable' | 'not_configured' | null;
}

/** Syncs run nightly (play-sync.config.ts), so "stale" means a night was missed, plus slack. Keep in step with that file. */
const STALE_AFTER_MS = 30 * 60 * 60_000;

export function envelopeOf<T>(
  rows: SnapshotRow[],
  kind: SnapshotKind,
  configured: boolean,
): Envelope<T> {
  if (!configured) {
    return {
      data: null,
      fetchedAt: null,
      stale: false,
      error: 'not_configured',
    };
  }
  const row = rows.find((r) => r.kind === kind);
  if (!row) return { data: null, fetchedAt: null, stale: false, error: null };
  const failed =
    row.last_error === 'permission' || row.last_error === 'unavailable';
  const hasData = row.payload !== null && row.payload !== undefined;
  const old = Date.now() - new Date(row.fetched_at).getTime() > STALE_AFTER_MS;
  return {
    data: hasData ? (row.payload as T) : null,
    fetchedAt: hasData ? row.fetched_at : null,
    stale: hasData && (old || failed),
    error: failed ? (row.last_error as 'permission' | 'unavailable') : null,
  };
}
