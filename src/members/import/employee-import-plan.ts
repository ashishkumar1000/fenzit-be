import { managerMaps, resolveManager } from './employee-import.manager-rules';
import type { CleanRow, RowIssue } from './employee-import.row-rules';
import type { ImportSnapshot } from './employee-import.snapshot';
import type { ValidationOutput } from './employee-import.validate';

export const ISSUE_MAX_CHARS = 500;
export const NOT_IMPORTED = 'This employee was not added.';

/** A row the run will try to create, with its manager reference resolved. */
export interface PendingRow {
  rowNumber: number;
  clean: CleanRow;
  /** Row number of a manager in this same file (null when there is none). */
  parentRowNumber: number | null;
  /** The manager's user id when the manager is already in this company. */
  existingManagerUserId: string | null;
}

export interface PlannedRow {
  rowNumber: number;
  name: string;
  status: 'pending' | 'skipped';
  issue: string | null;
}

export interface BatchPlan {
  /** Every row of the file, stored as the batch's rows. */
  planned: PlannedRow[];
  /** The rows the run will create. */
  pending: PendingRow[];
}

/**
 * Turns the validator's output into the batch: rows with an error are skipped
 * (Q-2), the rest are pending with their manager resolved. The manager is
 * matched the way the validator matched it (mobile when it cleans to one,
 * otherwise employee code), so the two never disagree.
 */
export function buildPlan(
  output: ValidationOutput,
  cleaned: Map<number, CleanRow>,
  snapshot: ImportSnapshot,
): BatchPlan {
  const { byPhone, byCode } = managerMaps(cleaned.values());
  const planned: PlannedRow[] = [];
  const pending: PendingRow[] = [];
  for (const result of output.results) {
    const clean = cleaned.get(result.rowNumber);
    if (!clean) continue;
    if (result.status === 'error') {
      planned.push({
        rowNumber: clean.rowNumber,
        name: clean.fullName,
        status: 'skipped',
        issue: issueText(result.issues),
      });
      continue;
    }
    planned.push({
      rowNumber: clean.rowNumber,
      name: clean.fullName,
      status: 'pending',
      issue: null,
    });
    pending.push(managerRef(clean, byPhone, byCode, snapshot));
  }
  return { planned, pending };
}

function issueText(issues: RowIssue[]): string {
  const text = issues
    .filter((i) => i.level === 'error')
    .map((i) => i.message)
    .join(' ');
  return (text || NOT_IMPORTED).slice(0, ISSUE_MAX_CHARS);
}

function managerRef(
  clean: CleanRow,
  byPhone: Map<string, CleanRow>,
  byCode: Map<string, CleanRow>,
  snapshot: ImportSnapshot,
): PendingRow {
  const base = { rowNumber: clean.rowNumber, clean };
  const raw = clean.reportsToRaw.trim();
  if (raw === '') {
    return { ...base, parentRowNumber: null, existingManagerUserId: null };
  }
  const ref = resolveManager(raw, byPhone, byCode, snapshot);
  if (ref.row) {
    return {
      ...base,
      parentRowNumber: ref.row.rowNumber,
      existingManagerUserId: null,
    };
  }
  return {
    ...base,
    parentRowNumber: null,
    existingManagerUserId: ref.existingId ?? null,
  };
}

/**
 * Managers before the people who report to them; ties by row number (Kahn's
 * algorithm, one row at a time, so chains of three or more work). A cycle is
 * already a validation error, so it cannot reach here; if one did, the leftover
 * rows are appended and fail as "manager not imported", never looped on.
 */
export function importOrder(rows: PendingRow[]): PendingRow[] {
  const sorted = [...rows].sort((a, b) => a.rowNumber - b.rowNumber);
  const inFile = new Set(sorted.map((r) => r.rowNumber));
  const done = new Set<number>();
  const out: PendingRow[] = [];
  let progressed = true;
  while (out.length < sorted.length && progressed) {
    progressed = false;
    for (const r of sorted) {
      if (done.has(r.rowNumber)) continue;
      const waiting =
        r.parentRowNumber !== null &&
        inFile.has(r.parentRowNumber) &&
        !done.has(r.parentRowNumber);
      if (waiting) continue;
      done.add(r.rowNumber);
      out.push(r);
      progressed = true;
      break;
    }
  }
  for (const r of sorted) if (!done.has(r.rowNumber)) out.push(r);
  return out;
}
