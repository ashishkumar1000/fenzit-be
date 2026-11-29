import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';
import type { CleanRow, RowIssue } from './employee-import.row-rules';
import { managers } from './employee-import.manager-rules';

/**
 * Checks that need more than one row: duplicates inside the file, managers
 * (existing or in the file), loops, depth, re-activation and shared accounts.
 * Returns extra issues keyed by sheet row number.
 */
export function checkFileRules(
  rows: ParsedRow[],
  cleaned: Map<number, CleanRow>,
  snapshot: ImportSnapshot,
): Map<number, RowIssue[]> {
  const out = new Map<number, RowIssue[]>();
  const add = (rowNumber: number, issue: RowIssue) => {
    const list = out.get(rowNumber) ?? [];
    list.push(issue);
    out.set(rowNumber, list);
  };
  const all = rows
    .map((r) => cleaned.get(r.rowNumber))
    .filter((c): c is CleanRow => c !== undefined);

  duplicateMobiles(all, add);
  duplicateCodes(all, snapshot, add);
  reactivations(all, snapshot, add);
  sameNameDifferentNumber(all, add);
  sharedBankAccounts(all, add);
  managers(all, snapshot, add);
  return out;
}

export type Add = (rowNumber: number, issue: RowIssue) => void;

function duplicateMobiles(all: CleanRow[], add: Add): void {
  const byPhone = groupBy(all, (r) => r.mobile);
  for (const group of byPhone.values()) {
    if (group.length < 2 || group[0].mobile === null) continue;
    for (const r of group) {
      add(r.rowNumber, {
        column: 'Mobile number',
        level: 'error',
        message: 'This mobile number appears more than once in the file.',
      });
    }
  }
}

function duplicateCodes(
  all: CleanRow[],
  snapshot: ImportSnapshot,
  add: Add,
): void {
  const byCode = groupBy(
    all.filter((r) => r.employeeCode !== null),
    (r) => r.employeeCode,
  );
  for (const group of byCode.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      add(r.rowNumber, {
        column: 'Employee code',
        level: 'error',
        message: 'This employee code appears more than once in the file.',
      });
    }
  }
  for (const r of all) {
    if (r.employeeCode === null) continue;
    const taken = snapshot.employeeCodes.get(r.employeeCode);
    if (!taken) continue;
    // A removed member with this code is the re-activation case (Q-6), not a clash.
    const sameAsRemoved =
      taken.status === 'removed' &&
      r.mobile !== null &&
      snapshot.phones.get(r.mobile)?.inThisCompany?.userId === taken.userId;
    if (sameAsRemoved) continue;
    add(r.rowNumber, {
      column: 'Employee code',
      level: 'error',
      message: 'This employee code is already used in the company.',
    });
  }
}

/** Q-6: a removed member keeps the old code; a different code in the file is a warning. */
function reactivations(
  all: CleanRow[],
  snapshot: ImportSnapshot,
  add: Add,
): void {
  for (const r of all) {
    if (r.mobile === null) continue;
    const state = snapshot.phones.get(r.mobile);
    if (!state?.inThisCompany || state.inThisCompany.status !== 'removed')
      continue;
    add(r.rowNumber, {
      column: 'Mobile number',
      level: 'warning',
      message:
        'This person was removed from the company earlier. They are added back with their old employee code.',
    });
    if (r.employeeCode !== null) {
      const oldCode = [...snapshot.employeeCodes.entries()].find(
        ([, v]) => v.userId === state.inThisCompany?.userId,
      )?.[0];
      if (oldCode && oldCode !== r.employeeCode) {
        add(r.rowNumber, {
          column: 'Employee code',
          level: 'warning',
          message: `Old code ${oldCode} is kept.`,
        });
      }
    }
  }
}

function sameNameDifferentNumber(all: CleanRow[], add: Add): void {
  const byName = groupBy(
    all.filter((r) => r.fullName !== ''),
    (r) => r.fullName.toLowerCase(),
  );
  for (const group of byName.values()) {
    const phones = new Set(
      group.map((r) => r.mobile).filter((p) => p !== null),
    );
    if (group.length < 2 || phones.size < 2) continue;
    for (const r of group) {
      add(r.rowNumber, {
        column: 'Full name',
        level: 'warning',
        message:
          'Another row has the same name with a different number. Check both are right.',
      });
    }
  }
}

function sharedBankAccounts(all: CleanRow[], add: Add): void {
  const byAccount = groupBy(
    all.filter((r) => r.bankAccount !== null),
    (r) => r.bankAccount,
  );
  for (const group of byAccount.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      add(r.rowNumber, {
        column: 'Bank account number',
        level: 'warning',
        message:
          'Another employee in this file has the same bank account number.',
      });
    }
  }
}

function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k) ?? [];
    list.push(item);
    map.set(k, list);
  }
  return map;
}
