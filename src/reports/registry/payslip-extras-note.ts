import { formatInr } from '../../common/format-inr';

/** The payslip's extra-payment sentence (28-12): what was recovered this
 *  month and, when money was carried, what the next run will collect. */
export function extrasNoteSentence(note: {
  recoveredThisMonth?: string;
  carriedToNextRun?: string;
}): string {
  const recovered = Number(note.recoveredThisMonth ?? 0);
  const carried = Number(note.carriedToNextRun ?? 0);
  // A carry from a salary head is not an extra-payment recovery: do not
  // print a ₹0.00 "recovered from extra payments" clause for it.
  let sentence =
    recovered > 0
      ? `Recovered ₹${formatInr(recovered)} this month from extra payments.`
      : '';
  if (carried > 0) {
    sentence += `${sentence ? ' ' : ''}₹${formatInr(carried)} will be recovered from the next salary.`;
  }
  return sentence;
}
