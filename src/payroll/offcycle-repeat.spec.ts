import {
  employeeLeftOn,
  repeatMonths,
  repeatSummaries,
  runSkipReason,
  summaryOf,
  type RunFacts,
} from './offcycle-repeat';

describe('repeatMonths', () => {
  it('returns consecutive months starting at the first', () => {
    expect(repeatMonths('2026-12', 3)).toEqual([
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
  });

  it('handles the full 12-month window', () => {
    const months = repeatMonths('2026-11', 12);
    expect(months).toHaveLength(12);
    expect(months[11]).toBe('2027-10');
    expect(new Set(months).size).toBe(12);
  });
});

describe('employeeLeftOn', () => {
  it('flags a staged month that starts after the exit date', () => {
    expect(employeeLeftOn('2026-12-15', '2027-01', 'staged')).toBe(
      '2026-12-15',
    );
  });

  it('does not flag the month that contains the exit date', () => {
    expect(employeeLeftOn('2026-12-15', '2026-12', 'staged')).toBeNull();
    expect(employeeLeftOn('2026-12-01', '2026-12', 'staged')).toBeNull();
  });

  it('flags the day after the exit date', () => {
    expect(employeeLeftOn('2026-11-30', '2026-12', 'staged')).toBe(
      '2026-11-30',
    );
  });

  it('never flags an applied line or a live employee', () => {
    expect(employeeLeftOn('2026-12-15', '2027-01', 'applied')).toBeNull();
    expect(employeeLeftOn(null, '2027-01', 'staged')).toBeNull();
  });
});

describe('summaryOf', () => {
  it('reports the last month, staged count and next staged month', () => {
    expect(
      summaryOf([
        { month: '2027-02', status: 'staged' },
        { month: '2026-12', status: 'applied' },
        { month: '2027-01', status: 'staged' },
      ]),
    ).toEqual({
      lastMonth: '2027-02',
      stagedLeft: 2,
      nextStagedMonth: '2027-01',
    });
  });

  it('reports no next month when every line is applied', () => {
    expect(summaryOf([{ month: '2026-12', status: 'applied' }])).toEqual({
      lastMonth: '2026-12',
      stagedLeft: 0,
      nextStagedMonth: null,
    });
  });
});

describe('runSkipReason', () => {
  const facts = (o: Partial<RunFacts> = {}): RunFacts => ({
    name: 'Asha Kumar',
    isOwner: false,
    status: 'active',
    exitDate: null,
    joinDate: '2026-01-01',
    ...o,
  });

  it.each([
    [
      'not an active employee (the owner)',
      facts({ isOwner: true }),
      'Asha Kumar is no longer an active employee.',
    ],
    [
      'not an active employee (status)',
      facts({ status: 'inactive' }),
      'Asha Kumar is no longer an active employee.',
    ],
    [
      'no joining date',
      facts({ joinDate: null }),
      'Asha Kumar has no joining date. Add it on their profile.',
    ],
    [
      'left before the month',
      facts({ exitDate: '2026-09-30' }),
      'Asha Kumar left on 30 Sep 2026.',
    ],
    [
      'joins after the month',
      facts({ joinDate: '2026-11-01' }),
      "Asha Kumar's joining date is 1 Nov 2026, after October 2026.",
    ],
  ])('names the reason: %s', (_n, f, expected) => {
    expect(runSkipReason(f, '2026-10', 'staged')).toBe(expected);
  });

  it('inactive wins over every other reason', () => {
    const f = facts({
      status: 'inactive',
      joinDate: null,
      exitDate: '2026-01-01',
    });
    expect(runSkipReason(f, '2026-10', 'staged')).toContain('no longer');
  });

  it('a missing joining date wins over the employment window', () => {
    const f = facts({ joinDate: null, exitDate: '2026-01-01' });
    expect(runSkipReason(f, '2026-10', 'staged')).toContain('no joining date');
  });

  it('boundaries: exit the day before the month skips, exit on the 1st does not', () => {
    expect(
      runSkipReason(facts({ exitDate: '2026-09-30' }), '2026-10', 'staged'),
    ).not.toBeNull();
    expect(
      runSkipReason(facts({ exitDate: '2026-10-01' }), '2026-10', 'staged'),
    ).toBeNull();
    expect(
      runSkipReason(facts({ exitDate: '2026-10-31' }), '2026-10', 'staged'),
    ).toBeNull();
  });

  it('boundaries: joining on the last day is fine, on the 1st of next month skips', () => {
    expect(
      runSkipReason(facts({ joinDate: '2026-10-31' }), '2026-10', 'staged'),
    ).toBeNull();
    expect(
      runSkipReason(facts({ joinDate: '2026-11-01' }), '2026-10', 'staged'),
    ).toContain('joining date is 1 Nov 2026');
    expect(
      runSkipReason(facts({ joinDate: '2026-10-01' }), '2026-10', 'staged'),
    ).toBeNull();
  });

  it('February in a leap year ends on the 29th', () => {
    expect(
      runSkipReason(facts({ joinDate: '2028-02-29' }), '2028-02', 'staged'),
    ).toBeNull();
    expect(
      runSkipReason(facts({ joinDate: '2028-03-01' }), '2028-02', 'staged'),
    ).not.toBeNull();
  });

  it('a line that is not staged never has a reason', () => {
    const bad = facts({ status: 'inactive', joinDate: null });
    expect(runSkipReason(bad, '2026-10', 'applied')).toBeNull();
  });

  it('unknown facts (names read failed) give null, never a guess', () => {
    expect(runSkipReason(null, '2026-10', 'staged')).toBeNull();
  });

  it('a null, empty or blank name reads "This employee"', () => {
    for (const name of [null, '', '   ']) {
      expect(
        runSkipReason(facts({ name, joinDate: null }), '2026-10', 'staged'),
      ).toBe('This employee has no joining date. Add it on their profile.');
    }
  });
});

describe('repeatSummaries', () => {
  it('turns a database failure into a plain 500, never a raw error', async () => {
    const pg = {
      withTransaction: jest
        .fn()
        .mockRejectedValue(new Error('connection refused')),
    };
    await expect(
      repeatSummaries(pg as never, 'tenant-1', ['group-1']),
    ).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to load the repeating extra payments' },
    });
  });
});
