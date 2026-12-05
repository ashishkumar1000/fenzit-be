import { pfBaseWithOffCycle, type OffCycleLine } from './offcycle-math';
import { pfDeduction } from './statutory';

/**
 * XP-8 row 3 (28-18): "salary owed from an earlier month" lines (tag wage)
 * join the PF wages, the ceiling binds the PF at exactly 12% of the ceiling,
 * and the excess is still paid as earnings. Two such lines share one
 * headroom: the PF depends on their TOTAL, never on which was made first.
 */
const CEILING = '15000';

function line(id: string, amount: number, tag: 'wage' | 'bonus'): OffCycleLine {
  return {
    id,
    membershipId: 'm1',
    label: id,
    amount,
    tag,
    status: 'staged',
  };
}

const pfOf = (basic: number, lines: OffCycleLine[]): string =>
  pfDeduction(String(pfBaseWithOffCycle(basic, lines)), CEILING).employee;

describe('PF headroom with earlier-month lines (XP-8 row 3)', () => {
  it('a ticked line that crosses the ceiling pays PF of exactly 12% x ceiling', () => {
    expect(pfOf(14000, [line('a', 5000, 'wage')])).toBe('1800.00');
  });

  it('the excess over the ceiling is still paid: the earning is untouched', () => {
    const lines = [line('a', 5000, 'wage')];
    expect(pfBaseWithOffCycle(14000, lines)).toBe(19000);
    expect(lines[0].amount).toBe(5000);
  });

  it('a ticked line that stays under the ceiling adds PF on the full base', () => {
    // 14,000 + 500 = 14,500 < 15,000 -> 12% of 14,500
    expect(pfOf(14000, [line('a', 500, 'wage')])).toBe('1740.00');
  });

  it('two ticked lines share the headroom: the PF follows their total, in either order', () => {
    const a = line('a', 700, 'wage');
    const b = line('b', 900, 'wage');
    // 14,000 + 1,600 = 15,600 -> capped at 15,000 -> 1,800.00
    expect(pfOf(14000, [a, b])).toBe('1800.00');
    expect(pfOf(14000, [b, a])).toBe('1800.00');
  });

  it('the headroom is used up exactly: base == ceiling gives 12% x ceiling', () => {
    expect(pfOf(14000, [line('a', 400, 'wage'), line('b', 600, 'wage')])).toBe(
      '1800.00',
    );
  });

  it('one rupee under the ceiling is one rupee of PF base', () => {
    expect(pfOf(14000, [line('a', 999, 'wage')])).toBe('1799.88');
  });

  it('a bonus never joins the PF base, however large', () => {
    expect(pfOf(10000, [line('a', 90000, 'bonus')])).toBe('1200.00');
  });

  it('a recovery never lowers the PF base', () => {
    expect(pfOf(10000, [line('a', -3000, 'wage')])).toBe('1200.00');
  });

  it('basic already above the ceiling: a ticked line adds no PF', () => {
    expect(pfOf(20000, [line('a', 5000, 'wage')])).toBe('1800.00');
  });
});
