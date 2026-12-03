/** Indian digit grouping with two decimals: 200000 becomes "2,00,000.00".
 *  Moved from the payslip template (story 28-8) so one copy serves the PDF
 *  and the API's plain-English messages. */
export function formatInr(rupees: number): string {
  return rupees.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** The same from an integer number of paise: no float division, so no
 *  artefacts (3500000 becomes "35,000.00"). */
export function formatInrPaise(paise: number): string {
  const whole = Math.trunc(paise / 100);
  const fraction = String(Math.abs(paise % 100)).padStart(2, '0');
  return `${whole.toLocaleString('en-IN')}.${fraction}`;
}
