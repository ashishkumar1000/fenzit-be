import { netFloor } from './net-floor';
import type { DeductionLine } from './run-math';

const head = (name: string, amount: number): DeductionLine => ({
  source: `head:${name}`,
  amount,
});
const row = (id: string, month: string, amount: number): DeductionLine => ({
  source: `recovery:${month}`,
  amount,
  recoveryId: id,
});
const extra = (id: string, amount: number): DeductionLine => ({
  source: `offcycle-recovery:${id}:Canteen`,
  amount,
});

const base = {
  esi: 0,
  heads: [] as DeductionLine[],
  ledger: [] as DeductionLine[],
  extras: [] as DeductionLine[],
};

describe('netFloor (28-12) — the money checks', () => {
  it('(a) takes an extra recovery in full under a comfortable net', () => {
    const r = netFloor({
      ...base,
      gross: 20000,
      pf: 1800,
      tds: 0,
      extras: [extra('x1', 15000)],
    });
    expect(r.totalDeductions).toBe('16800.00');
    expect(r.netWages).toBe('3200.00');
    expect(r.carried).toBe('0.00');
    expect(r.extrasRecovered).toBe('15000.00');
  });

  it('(b) floors the net at zero and carries the unabsorbed part', () => {
    const r = netFloor({
      ...base,
      gross: 16000,
      pf: 1800,
      tds: 0,
      extras: [extra('x1', 20000)],
    });
    expect(r.extrasRecovered).toBe('14200.00');
    expect(r.netWages).toBe('0.00');
    expect(r.carried).toBe('5800.00');
  });

  it('(c) never scales heads — they deduct in full', () => {
    const r = netFloor({
      ...base,
      gross: 10000,
      pf: 0,
      tds: 0,
      heads: [head('A', 3000), head('B', 3000)],
    });
    expect(r.netWages).toBe('4000.00');
    expect(r.carried).toBe('0.00');
    expect(r.lines.filter((l) => l.source.startsWith('head:'))).toHaveLength(2);
  });

  it('(d) PF first, ESI, TDS next, and the TDS shortfall is reported', () => {
    const r = netFloor({ ...base, gross: 1000, pf: 1800, tds: 500 });
    expect(r.lines).toEqual([
      { source: 'pf_employee', amount: 1000 },
      { source: 'esi_employee', amount: 0 },
      { source: 'tds', amount: 0 },
    ]);
    expect(r.tdsShort).toBe('500.00');
    expect(r.netWages).toBe('0.00');
  });

  it('(e) deductions exactly at gross leave a zero net and no carry', () => {
    const r = netFloor({
      ...base,
      gross: 5000,
      pf: 1000,
      tds: 1000,
      heads: [head('A', 3000)],
    });
    expect(r.netWages).toBe('0.00');
    expect(r.carried).toBe('0.00');
  });

  it('one paise of deductions over gross carries exactly that paise', () => {
    const r = netFloor({
      ...base,
      gross: 5000,
      pf: 1000,
      tds: 1000,
      heads: [head('A', 3000.01)],
    });
    expect(r.netWages).toBe('0.00');
    expect(r.carried).toBe('0.01');
  });

  it('ledger rows absorb oldest first and a partially absorbed row is never re-raised', () => {
    const r = netFloor({
      ...base,
      gross: 1000,
      pf: 0,
      tds: 0,
      ledger: [row('r-1', '2026-10', 600), row('r-2', '2026-11', 600)],
    });
    expect(r.absorbedByRow.get('r-1')).toBe(600);
    expect(r.absorbedByRow.get('r-2')).toBe(400);
    expect(r.carried).toBe('0.00'); // a ledger remainder keeps its own row
    expect(r.netWages).toBe('0.00');
  });

  it('extras absorb in creation order and a zero-absorbed extra is not emitted', () => {
    const r = netFloor({
      ...base,
      gross: 500,
      pf: 0,
      tds: 0,
      extras: [extra('x1', 300), extra('x2', 400)],
    });
    expect(
      r.lines.filter((l) => l.source.startsWith('offcycle-recovery:')),
    ).toEqual([
      { source: 'offcycle-recovery:x1:Canteen', amount: 300 },
      { source: 'offcycle-recovery:x2:Canteen', amount: 200 },
    ]);
    expect(r.carried).toBe('200.00');
    expect(r.extrasRecovered).toBe('500.00');
  });

  it('an extra that absorbs nothing stays off the slip', () => {
    const r = netFloor({
      ...base,
      gross: 300,
      pf: 0,
      tds: 0,
      extras: [extra('x1', 300), extra('x2', 400)],
    });
    expect(
      r.lines.filter((l) => l.source.startsWith('offcycle-recovery:')),
    ).toEqual([{ source: 'offcycle-recovery:x1:Canteen', amount: 300 }]);
    expect(r.carried).toBe('400.00');
    expect(r.extrasRecovered).toBe('300.00');
  });

  it('carries heads and extras together', () => {
    const r = netFloor({
      ...base,
      gross: 1000,
      pf: 0,
      tds: 0,
      heads: [head('A', 800)],
      extras: [extra('x1', 500)],
    });
    expect(r.carried).toBe('300.00');
  });

  it('absorbs a ledger row before an extra recovery', () => {
    const r = netFloor({
      ...base,
      gross: 1000,
      pf: 0,
      tds: 0,
      ledger: [row('r-1', '2026-10', 800)],
      extras: [extra('x1', 500)],
    });
    expect(r.absorbedByRow.get('r-1')).toBe(800);
    expect(r.extrasRecovered).toBe('200.00');
    expect(r.carried).toBe('300.00');
  });

  it('rounding never drifts a paisa across many lines', () => {
    const r = netFloor({
      ...base,
      gross: 100,
      pf: 0,
      tds: 0,
      heads: Array.from({ length: 30 }, (_, i) => head(`H${i}`, 3.34)),
    });
    const total = r.lines.reduce((sum, l) => sum + l.amount, 0);
    expect(Math.round(total * 100) / 100).toBe(100);
    expect(r.carried).toBe('0.20');
  });

  it('a zero gross deducts nothing and carries every head', () => {
    const r = netFloor({
      ...base,
      gross: 0,
      pf: 500,
      tds: 0,
      heads: [head('A', 200)],
    });
    expect(r.totalDeductions).toBe('0.00');
    expect(r.carried).toBe('200.00');
  });

  it('ESI comes off after PF and before TDS, heads and the ledger', () => {
    const r = netFloor({
      ...base,
      gross: 1000,
      pf: 400,
      esi: 300,
      tds: 200,
      heads: [head('A', 500)],
    });
    expect(r.lines.map((l) => [l.source, l.amount])).toEqual([
      ['pf_employee', 400],
      ['esi_employee', 300],
      ['tds', 200],
      ['head:A', 100],
    ]);
    expect(r.esiShort).toBe('0.00');
  });

  it('when the wage cannot cover ESI the shortfall is reported, never negative net', () => {
    const r = netFloor({ ...base, gross: 500, pf: 400, esi: 300, tds: 0 });
    expect(r.lines.find((l) => l.source === 'esi_employee')?.amount).toBe(100);
    expect(r.esiShort).toBe('200.00');
    expect(r.netWages).toBe('0.00');
  });

  it('PF is taken first, so a tiny wage leaves ESI nothing', () => {
    const r = netFloor({ ...base, gross: 300, pf: 300, esi: 50, tds: 0 });
    expect(r.lines.find((l) => l.source === 'esi_employee')?.amount).toBe(0);
    expect(r.esiShort).toBe('50.00');
  });
});
