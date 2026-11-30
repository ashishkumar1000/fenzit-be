import type { ImportSnapshot } from './employee-import.snapshot';
import type { CleanRow } from './employee-import.row-rules';
import type { Add } from './employee-import.file-rules';
import { MAX_HIERARCHY_DEPTH } from '../../common/members/hierarchy';
import { cleanMobile } from './employee-import.fields';

/**
 * Manager rules (Q-3): the manager is an existing member (invited or active,
 * not disabled) or a row in this file. Loops and depth are checked on the
 * in-file graph. "There is a problem with this employee's manager details." needs every row's final status,
 * so `validate.ts` adds it after these rules (`managerRowErrors`).
 */
export function managers(
  all: CleanRow[],
  snapshot: ImportSnapshot,
  add: Add,
): void {
  const { byPhone: rowByPhone, byCode: rowByCode } = managerMaps(all);
  const parentOf = new Map<number, CleanRow | 'existing' | null>();
  for (const r of all) {
    const raw = r.reportsToRaw.trim();
    if (raw === '') {
      parentOf.set(r.rowNumber, null);
      continue;
    }
    const ref = resolveManager(raw, rowByPhone, rowByCode, snapshot);
    const sameFile = ref.row;
    if (sameFile) {
      if (sameFile.rowNumber === r.rowNumber) {
        add(r.rowNumber, {
          column: 'Manager',
          level: 'error',
          message: 'An employee cannot be their own manager.',
        });
        parentOf.set(r.rowNumber, null); // reported once; the loop walk must not add a second error
        continue;
      }
      parentOf.set(r.rowNumber, sameFile);
      continue;
    }
    const existingId = ref.existingId;
    if (!existingId) {
      add(r.rowNumber, {
        column: 'Manager',
        level: 'error',
        message:
          'We could not find this manager. Enter the mobile number or employee ID of an existing employee, or someone in this file.',
      });
      parentOf.set(r.rowNumber, null);
      continue;
    }
    const member = snapshot.membersById.get(existingId);
    const usable =
      member !== undefined &&
      !member.disabled &&
      (member.status === 'active' || member.status === 'invited');
    if (!usable) {
      add(r.rowNumber, {
        column: 'Manager',
        level: 'error',
        message:
          'This manager is no longer an active employee of your company.',
      });
    }
    parentOf.set(r.rowNumber, 'existing');
  }

  // Walk each row up through in-file managers: a loop is an error on every row
  // IN it. A row that only leads into a loop is left alone (it is fixed by fixing the loop).
  for (const r of all) {
    const seen = new Set<number>();
    let cur: CleanRow | 'existing' | null | undefined = r;
    let depth = 0;
    while (cur && cur !== 'existing') {
      if (seen.has(cur.rowNumber)) {
        if (cur.rowNumber === r.rowNumber) {
          add(r.rowNumber, {
            column: 'Manager',
            level: 'error',
            message:
              'The manager details are incorrect. Please check that employees do not report to each other in a way that creates a loop.',
          });
        }
        depth = 0;
        break;
      }
      seen.add(cur.rowNumber);
      depth += 1;
      cur = parentOf.get(cur.rowNumber) ?? null;
    }
    // In-file chain only. The existing-manager depth is re-checked at save (assertManagerAssignable).
    if (depth > MAX_HIERARCHY_DEPTH) {
      add(r.rowNumber, {
        column: 'Manager',
        level: 'error',
        message: `This reporting structure cannot have more than ${MAX_HIERARCHY_DEPTH} levels.`,
      });
    }
  }
}

/**
 * A "Reports to" value: tried as a mobile first, then as an employee code, so
 * a numeric-looking code still matches. Codes match case-insensitively (as
 * people type them). The commit plan uses the same function, so the two agree.
 */
export function resolveManager(
  raw: string,
  rowByPhone: Map<string, CleanRow>,
  rowByCode: Map<string, CleanRow>,
  snapshot: ImportSnapshot,
): { row: CleanRow | undefined; existingId: string | undefined } {
  const phone = cleanMobile(raw);
  const code = raw.toUpperCase();
  const row =
    (phone !== null ? rowByPhone.get(phone) : undefined) ?? rowByCode.get(code);
  if (row) return { row, existingId: undefined };
  const existingId =
    (phone !== null ? snapshot.memberIdByPhone.get(phone) : undefined) ??
    snapshot.memberIdByCode.get(code);
  return { row: undefined, existingId };
}

/** In-file lookups for `resolveManager`. Duplicated keys are already row errors; the first row wins. */
export function managerMaps(all: Iterable<CleanRow>): {
  byPhone: Map<string, CleanRow>;
  byCode: Map<string, CleanRow>;
} {
  const byPhone = new Map<string, CleanRow>();
  const byCode = new Map<string, CleanRow>();
  for (const r of all) {
    if (r.mobile !== null && !byPhone.has(r.mobile)) byPhone.set(r.mobile, r);
    const code = r.employeeCode?.toUpperCase();
    if (code !== undefined && !byCode.has(code)) byCode.set(code, r);
  }
  return { byPhone, byCode };
}

/**
 * Plan 4 scope 2: a row whose in-file manager row will be skipped (it has an
 * error) gets an error too, so the review screen matches what the import does.
 * Repeats until stable, so a chain of three flags every row below the bad one.
 */
export function managerRowErrors(
  all: CleanRow[],
  snapshot: ImportSnapshot,
  hasError: (rowNumber: number) => boolean,
): number[] {
  const { byPhone, byCode } = managerMaps(all);
  const bad = new Set(
    all.filter((r) => hasError(r.rowNumber)).map((r) => r.rowNumber),
  );
  const flagged: number[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of all) {
      if (bad.has(r.rowNumber) || r.reportsToRaw.trim() === '') continue;
      const parent = resolveManager(
        r.reportsToRaw.trim(),
        byPhone,
        byCode,
        snapshot,
      ).row;
      if (
        parent &&
        parent.rowNumber !== r.rowNumber &&
        bad.has(parent.rowNumber)
      ) {
        bad.add(r.rowNumber);
        flagged.push(r.rowNumber);
        changed = true;
      }
    }
  }
  return flagged;
}
