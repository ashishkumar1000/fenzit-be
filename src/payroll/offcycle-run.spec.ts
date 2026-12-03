import type { Logger } from '@nestjs/common';
import {
  carriedAuditEntries,
  changedWhileCalculatingMessage,
  extrasNote,
  lineFingerprint,
  orphanAuditEntries,
  priorAppliedAnnualByMembership,
  recoveredAmounts,
} from './offcycle-run';

const logger = { error: jest.fn() } as unknown as Logger;

describe('lineFingerprint (28-12)', () => {
  const line = {
    id: 'l1',
    membershipId: 'm1',
    label: 'Bonus',
    amount: 5000,
    tag: 'bonus',
    status: 'staged',
  };

  it('is stable regardless of row order', () => {
    const other = { ...line, id: 'l2' };
    expect(lineFingerprint([line, other])).toEqual(
      lineFingerprint([other, line]),
    );
  });

  it('changes on any field the run reads', () => {
    const base = lineFingerprint([line]);
    for (const patch of [
      { id: 'l9' },
      { membershipId: 'm9' },
      { label: 'Other' },
      { amount: 5000.01 },
      { tag: 'wage' },
      { status: 'applied' },
    ]) {
      expect(lineFingerprint([{ ...line, ...patch }])).not.toEqual(base);
    }
  });
});

describe('extrasNote (28-12)', () => {
  it('is empty when nothing was recovered and nothing carried', () => {
    expect(
      extrasNote({
        hasExtraRecovery: false,
        recovered: '0.00',
        carried: '0.00',
      }),
    ).toEqual({});
  });

  it('carries both figures for a recovery month', () => {
    expect(
      extrasNote({
        hasExtraRecovery: true,
        recovered: '14200.00',
        carried: '0.00',
      }),
    ).toEqual({ recoveredThisMonth: '14200.00', carriedToNextRun: '0.00' });
  });

  it('sets the note for a carry alone (a head shortfall)', () => {
    expect(
      extrasNote({
        hasExtraRecovery: false,
        recovered: '0.00',
        carried: '100.00',
      }),
    ).toEqual({ recoveredThisMonth: '0.00', carriedToNextRun: '100.00' });
  });
});

describe('audit entries (28-12)', () => {
  it('names the skip reason per orphaned line', () => {
    expect(
      orphanAuditEntries(
        [
          {
            id: 'l1',
            membershipId: 'm1',
            label: 'Bonus',
            amount: 100,
            tag: 'bonus',
            status: 'staged',
          },
        ],
        '2026-12',
        new Map([['m1', 'missing_join_date']]),
      ),
    ).toEqual([
      {
        id: 'l1',
        membershipId: 'm1',
        month: '2026-12',
        label: 'Bonus',
        amount: 100,
        reason: 'missing_join_date',
      },
    ]);
  });

  it('an employee outside the population reads not_active_employee', () => {
    const [entry] = orphanAuditEntries(
      [
        {
          id: 'l1',
          membershipId: 'm2',
          label: 'Bonus',
          amount: 100,
          tag: 'bonus',
          status: 'staged',
        },
      ],
      '2026-12',
      new Map(),
    );
    expect(entry['reason']).toBe('not_active_employee');
  });

  it('maps carried lines', () => {
    expect(
      carriedAuditEntries([{ membershipId: 'm1', amount: '5800.00' }]),
    ).toEqual([{ membershipId: 'm1', amount: '5800.00' }]);
  });
});

describe('changedWhileCalculatingMessage', () => {
  it('names the month and the remedy', () => {
    expect(changedWhileCalculatingMessage('2026-12')).toBe(
      'Extra payments for December 2026 changed while payroll was calculating. Run December 2026 again.',
    );
  });
});

describe('recoveredAmounts (28-12)', () => {
  const admin = (rows: unknown[]) => ({
    from: jest.fn(() => {
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in']) b[m] = jest.fn(() => b);
      b['then'] = (resolve: (v: unknown) => void) =>
        resolve({ data: rows, error: null });
      return b;
    }),
  });

  const applied = {
    id: '33333333-3333-4333-8333-333333333331',
    membershipId: 'm1',
    month: '2026-12',
    amount: -5000,
    status: 'applied',
  };

  it('reads the id-shaped source and ignores other recoveries', async () => {
    const result = await recoveredAmounts(
      admin([
        {
          membership_id: 'm1',
          salary_period: '2026-12',
          deduction_lines: [
            {
              source:
                'offcycle-recovery:33333333-3333-4333-8333-333333333331:Canteen',
              amount: '4200.00',
            },
            { source: 'recovery:2026-09', amount: '100' },
          ],
        },
      ]) as never,
      logger,
      't1',
      [applied],
    );
    expect(result.get('33333333-3333-4333-8333-333333333331')).toBe(4200);
  });

  it('a legacy payslip with no id-shaped source answers null', async () => {
    const result = await recoveredAmounts(
      admin([
        {
          membership_id: 'm1',
          salary_period: '2026-12',
          extras_note: {},
          deduction_lines: [
            { source: 'offcycle-recovery:Canteen', amount: '4200.00' },
          ],
        },
      ]) as never,
      logger,
      't1',
      [applied],
    );
    expect(result.get('33333333-3333-4333-8333-333333333331')).toBeNull();
  });

  it('an Applied recovery missing from its payslip answers 0', async () => {
    const result = await recoveredAmounts(
      admin([
        {
          membership_id: 'm1',
          salary_period: '2026-12',
          extras_note: {},
          deduction_lines: [
            {
              source:
                'offcycle-recovery:44444444-4444-4444-8444-444444444444:Canteen',
              amount: '100.00',
            },
          ],
        },
      ]) as never,
      logger,
      't1',
      [applied],
    );
    expect(result.get('33333333-3333-4333-8333-333333333331')).toBe(0);
  });

  it('a post-28-12 payslip that took nothing answers 0, not null', async () => {
    const result = await recoveredAmounts(
      admin([
        {
          membership_id: 'm1',
          salary_period: '2026-12',
          deduction_lines: [
            { source: 'pf_employee', amount: '1800.00' },
            { source: 'head:Staff Welfare', amount: '200.00' },
          ],
          extras_note: {
            recoveredThisMonth: '0.00',
            carriedToNextRun: '4200.00',
          },
        },
      ]) as never,
      logger,
      't1',
      [applied],
    );
    expect(result.get('33333333-3333-4333-8333-333333333331')).toBe(0);
  });

  it('never reads for staged or earning lines', async () => {
    const fake = admin([]);
    const result = await recoveredAmounts(fake as never, logger, 't1', [
      { ...applied, status: 'staged' },
      { ...applied, id: '55555555-5555-4555-8555-555555555555', amount: 5000 },
    ]);
    expect(result.size).toBe(0);
    expect(fake.from).not.toHaveBeenCalled();
  });
});

describe('priorAppliedAnnualByMembership (28-12)', () => {
  it('sums the earlier Applied lines per membership through pg', async () => {
    const pg = {
      withTransaction: jest.fn((work: (tx: unknown) => unknown) =>
        work({
          query: jest.fn().mockResolvedValue({
            rows: [{ membership_id: 'm1', total: '-2000.00' }],
          }),
        }),
      ),
    };
    const totals = await priorAppliedAnnualByMembership(
      pg as never,
      't1',
      '2026-12',
      '2026-04',
    );
    expect(totals.get('m1')).toBe(-2000);
  });

  it('a read failure fails the run plainly', async () => {
    const pg = {
      withTransaction: jest.fn(() => Promise.reject(new Error('down'))),
    };
    await expect(
      priorAppliedAnnualByMembership(pg as never, 't1', '2026-12', '2026-04'),
    ).rejects.toThrow('the earlier extra payments could not be loaded');
  });
});
