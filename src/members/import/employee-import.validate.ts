import type { ImportSnapshot } from './employee-import.snapshot';
import type { ParsedRow } from './employee-import.parse';
import {
  checkRowFields,
  type CleanRow,
  type RowIssue,
} from './employee-import.row-rules';
import { checkFileRules } from './employee-import.file-rules';
import { managerRowErrors } from './employee-import.manager-rules';

export interface RowResult {
  rowNumber: number;
  /** ready = no issues; warning = importable with a note; error = skipped on import. */
  status: 'ready' | 'warning' | 'error';
  issues: RowIssue[];
}

export interface ValidationOutput {
  results: RowResult[];
  counts: { total: number; ready: number; warning: number; error: number };
}

/** The validation result plus each row's cleaned values (the commit writes them). */
export interface DetailedValidation {
  output: ValidationOutput;
  cleaned: Map<number, CleanRow>;
}

/**
 * Validates parsed rows against the snapshot. Pure: no DB access, no I/O.
 * `todayIso` is the company's "today" (IST), passed in so the result is
 * deterministic for a given input.
 */
export function validateRowsDetailed(
  rows: ParsedRow[],
  snapshot: ImportSnapshot,
  todayIso: string,
): DetailedValidation {
  const cleaned = new Map<number, CleanRow>();
  const issues = new Map<number, RowIssue[]>();
  for (const row of rows) {
    const { clean, issues: rowIssues } = checkRowFields(
      row,
      snapshot,
      todayIso,
    );
    cleaned.set(row.rowNumber, clean);
    issues.set(row.rowNumber, [...rowIssues]);
  }
  const fileIssues = checkFileRules(rows, cleaned, snapshot);
  for (const [rowNumber, list] of fileIssues) {
    issues.get(rowNumber)?.push(...list);
  }
  const hasError = (n: number) =>
    (issues.get(n) ?? []).some((i) => i.level === 'error');
  for (const n of managerRowErrors([...cleaned.values()], snapshot, hasError)) {
    issues.get(n)?.push({
      column: 'Manager',
      level: 'error',
      message:
        "The manager's details have a problem. Please fix that employee's row first, or leave the Manager field empty.",
    });
  }

  const results: RowResult[] = rows.map((row) => {
    const list = issues.get(row.rowNumber) ?? [];
    const hasError = list.some((i) => i.level === 'error');
    const hasWarning = list.some((i) => i.level === 'warning');
    return {
      rowNumber: row.rowNumber,
      status: hasError ? 'error' : hasWarning ? 'warning' : 'ready',
      issues: list,
    };
  });
  const counts = { total: results.length, ready: 0, warning: 0, error: 0 };
  for (const r of results) counts[r.status] += 1;
  return { output: { results, counts }, cleaned };
}

/** The check screens' shape: the results and counts, no cleaned values. */
export function validateRows(
  rows: ParsedRow[],
  snapshot: ImportSnapshot,
  todayIso: string,
): ValidationOutput {
  return validateRowsDetailed(rows, snapshot, todayIso).output;
}
