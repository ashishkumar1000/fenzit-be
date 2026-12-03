import { employeeLeftOn, repeatMonths, summaryOf } from './offcycle-repeat';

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
