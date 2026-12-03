import { extrasNoteSentence } from './payslip-extras-note';

describe('extrasNoteSentence (28-12)', () => {
  it('names what was recovered and what is carried', () => {
    expect(
      extrasNoteSentence({
        recoveredThisMonth: '14200.00',
        carriedToNextRun: '5800.00',
      }),
    ).toBe(
      'Recovered ₹14,200.00 this month from extra payments. ₹5,800.00 will be recovered from the next salary.',
    );
  });

  it('a recovery-only note has one sentence', () => {
    expect(
      extrasNoteSentence({
        recoveredThisMonth: '2000.00',
        carriedToNextRun: '0.00',
      }),
    ).toBe('Recovered ₹2,000.00 this month from extra payments.');
  });

  it('a head-only carry never claims an extra-payment recovery', () => {
    expect(
      extrasNoteSentence({
        recoveredThisMonth: '0.00',
        carriedToNextRun: '100.00',
      }),
    ).toBe('₹100.00 will be recovered from the next salary.');
  });
});
