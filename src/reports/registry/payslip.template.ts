import type { Content } from 'pdfmake/interfaces';
import { BadRequestException } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { formatInr } from '../../common/format-inr';
import { extrasNoteSentence } from './payslip-extras-note';
import {
  brand,
  gray,
  FONT_FAMILY,
  PAGE_MARGINS,
} from '../templates/brand-kit/brand-theme';
import { FONT_SEMIBOLD } from '../templates/brand-kit/brand-assets';
import {
  dataTable,
  pageFooter,
  sectionTitle,
} from '../templates/brand-kit/page-chrome';
import type { ReportDocument } from './report-definition';
import type { PayslipSnapshot } from './payslip.data';

/**
 * Form V wage-slip template (23-8, CoW rule 52). Renders ONLY from the
 * snapshot row the fetcher read — every amount is a stored column or line,
 * never recomputed here. Field map:
 *  - Date of issue = the date the owner locked the month (28-4), saved on
 *    the row as issued_on; "Not issued yet" before the lock. There is no
 *    payment date and no attendance cut-off row any more.
 *  - Establishment name + address from the snapshot columns.
 *  - Employee identity: name, father's/mother's/spouse name, designation,
 *    UAN, bank account number (+ code, PAN, join date as product extras).
 *  - Wage-rate break-up = earning_lines (their sum IS gross_earnings —
 *    the per-line rounding contract).
 *  - Total attendance = payable / LOP / paid days + days worked; overtime
 *    ₹0.00 (no overtime surface exists).
 *  - Leave balances = the leave_balances snapshot (as of the pay-period's
 *    last day), per enabled accrual-bearing type; omitted when empty.
 *  - Deductions: PF (pf_employee), ESI = the deduction line whose source
 *    normalises (trim, case-insensitive, "head:" stripped) to "esi" — else
 *    ₹0.00 (best-effort name matching; no ESI computation exists), TDS =
 *    the tds column, then each remaining head/recovery line by name.
 *  - Net wages paid = net_wages. PAN missing renders BLANK — the warning
 *    lives on the run summary, never fabricated on the slip.
 */

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** pdfmake's Margins is a fixed tuple — arrays lose that in inference. */
function margins(
  a: number,
  b: number,
  c: number,
  d: number,
): [number, number, number, number] {
  return [a, b, c, d];
}

/** A day count as the leave table's every cell — plain, no ₹ grouping
 *  (0.5, 8, 12.5); the captured values are already 2dp-rounded. A corrupt
 *  (non-numeric) figure renders the dash placeholder — never "NaN". */
function days(amount: number): string {
  const value = Number(amount);
  return Number.isFinite(value) ? value.toString() : '—';
}

/** "03 December 2026" for "2026-12-03" — the lock date off the snapshot;
 *  "Not issued yet" before the month is locked (or for a malformed value). */
export function issuedOnLabel(issuedOn: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(issuedOn ?? '');
  if (!match) return 'Not issued yet';
  const monthName = MONTHS[Number(match[2]) - 1];
  return monthName ? `${match[3]} ${monthName} ${match[1]}` : 'Not issued yet';
}

/** A head/recovery source as a human label: "head:Insurance" → "Insurance",
 *  "recovery:2026-09" → "Recovery (2026-09)",
 *  "offcycle-recovery:<lineId>:Advance clawback" → "Advance clawback", and
 *  an older "offcycle-recovery:Advance clawback" also strips the prefix. */
// Mirrors OFFCYCLE_DEDUCTION_PREFIX in src/payroll/offcycle-math.ts — kept
// literal here so the template stays a dependency-free pure module.
const OFFCYCLE_RECOVERY_SOURCE_PREFIX = 'offcycle-recovery:';

export function deductionLabel(source: string): string {
  if (source.startsWith('recovery:')) {
    return `Recovery (${source.slice('recovery:'.length)})`;
  }
  if (source.startsWith(OFFCYCLE_RECOVERY_SOURCE_PREFIX)) {
    const rest = source.slice(OFFCYCLE_RECOVERY_SOURCE_PREFIX.length);
    const withId = /^[0-9a-f-]{36}:(.*)$/.exec(rest);
    return withId ? withId[1] : rest;
  }
  return source.startsWith('head:') ? source.slice('head:'.length) : source;
}

/** "esi" under the agreed normalisation: strip the head: prefix, trim,
 *  lower-case (a saved head is recorded as `head:<name>`). */
function normalisedSource(source: string): string {
  return source
    .replace(/^head:/, '')
    .trim()
    .toLowerCase();
}

function blank(value: string | null | undefined): string {
  return value == null || value.trim() === '' ? '' : value.trim();
}

function dash(value: string | null | undefined): string {
  return value == null || value.trim() === '' ? '—' : value.trim();
}

/** Label/value pairs as a hairline two-column table. */
function kvTable(pairs: Array<[string, string]>): Content {
  return {
    table: {
      widths: [150, 'auto'],
      body: pairs.map(([label, value]) => [
        {
          text: label,
          color: brand.textMuted,
          fontSize: 8.5,
          font: FONT_SEMIBOLD,
        },
        { text: value === '' ? '' : value, fontSize: 9.5 },
      ]),
    },
    layout: {
      hLineStyle: () => ({ color: gray[200], lineWidth: 0.5 }),
      vLineStyle: () => null,
      paddingLeft: () => 0,
      paddingRight: () => 6,
      paddingTop: () => 3,
      paddingBottom: () => 3,
    },
    // Blank PAN stays blank: an empty second cell must not collapse the row.
    dontBreakRows: true,
  } as Content;
}

export function buildPayslipDocument(data: unknown): ReportDocument {
  const slip = data as PayslipSnapshot | null;
  if (
    !slip ||
    typeof slip.slip_number !== 'string' ||
    typeof slip.salary_period !== 'string'
  ) {
    throw new BadRequestException({
      error_code: ErrorCode.REPORT_GENERATION_FAILED,
      message: 'The payslip snapshot is incomplete — the PDF cannot be built',
    });
  }

  const issuedOn = issuedOnLabel(slip.issued_on);
  const periodLabel =
    slip.wage_period_start && slip.wage_period_end
      ? `${slip.wage_period_start} to ${slip.wage_period_end}`
      : slip.salary_period;

  // -- deductions -------------------------------------------------------
  // A source rendered from a snapshot COLUMN must not render again as a
  // stored line — the run engine records pf_employee and tds in
  // deduction_lines too (and the PF override/recovery machinery), so the
  // "others" filter drops every column-rendered source, not just ESI.
  const COLUMN_RENDERED_SOURCES = new Set(['esi', 'pf_employee', 'tds']);
  const esiLine = slip.deduction_lines.find(
    (line) => normalisedSource(line.source) === 'esi',
  );
  const esiAmount = esiLine ? Number(esiLine.amount) : 0;
  const otherLines = slip.deduction_lines.filter(
    (line) => !COLUMN_RENDERED_SOURCES.has(normalisedSource(line.source)),
  );

  const deductionRows = [
    ['Employee PF contribution', formatInr(Number(slip.pf_employee))],
    ['ESI', formatInr(esiAmount)],
    ['TDS (income tax)', formatInr(Number(slip.tds))],
    ...otherLines.map((line) => [
      deductionLabel(line.source),
      formatInr(Number(line.amount)),
    ]),
    ['Total deductions', formatInr(Number(slip.total_deductions))],
  ];

  // -- wage-rate break-up ----------------------------------------------
  const earningRows = slip.earning_lines.map((line) => [
    line.name,
    formatInr(Number(line.amount)),
  ]);

  // -- leave balances (23-13) -------------------------------------------
  const leaveBalanceRows = slip.leave_balances ?? [];

  const content: Content[] = [
    // Establishment header + date of issue (Form V's first mandated field).
    {
      columns: [
        {
          stack: [
            {
              text: blank(slip.establishment_name) || '—',
              fontSize: 15,
              font: FONT_SEMIBOLD,
              color: brand.text,
            },
            ...(slip.establishment_address
              ? [
                  {
                    text: slip.establishment_address,
                    fontSize: 9,
                    color: brand.textMuted,
                    margin: margins(0, 2, 0, 0),
                  },
                ]
              : []),
          ],
          width: '*',
        },
        {
          stack: [
            {
              text: 'Wage Slip',
              fontSize: 12,
              font: FONT_SEMIBOLD,
              color: brand.primary,
              alignment: 'right',
            },
            {
              text: 'Form V · Code on Wages (Central) Rules, 2026, rule 52',
              fontSize: 8,
              color: brand.textMuted,
              alignment: 'right',
            },
            {
              text: `Date of issue: ${issuedOn}`,
              fontSize: 9,
              color: brand.textBody,
              alignment: 'right',
              margin: margins(0, 4, 0, 0),
            },
          ],
          width: 'auto',
        },
      ],
      margin: margins(0, 0, 0, 10),
    },
    {
      canvas: [
        {
          type: 'line',
          x1: 0,
          y1: 0,
          x2: 515,
          y2: 0,
          lineWidth: 1,
          lineColor: brand.border,
        },
      ],
      margin: margins(0, 0, 0, 10),
    },
    sectionTitle('Employee', 'user'),
    kvTable([
      ['Employee name', blank(slip.employee_name)],
      ["Father's name", blank(slip.father_name)],
      ["Mother's name", blank(slip.mother_name)],
      ["Spouse's name", blank(slip.spouse_name)],
      ['Designation', blank(slip.designation)],
      ['Department', blank(slip.department)],
      ['Employee code', blank(slip.employee_code)],
      ['PAN', blank(slip.pan)],
      ['UAN', blank(slip.uan_number)],
      ['Bank account number', blank(slip.bank_account_number)],
      ['IFSC code', blank(slip.ifsc_code)],
      ['Bank name', blank(slip.bank_name)],
      ['Date of joining', dash(slip.date_of_joining)],
    ]),
    sectionTitle('Wage period'),
    kvTable([
      ['Wage period', periodLabel],
      ['Wage month', slip.salary_period],
      ['Slip number', slip.slip_number],
      ['Wage divisor', dash(slip.divisor_convention)],
    ]),
    sectionTitle('Wage-rate break-up'),
    dataTable(
      [
        { header: 'Component', width: '*' },
        { header: 'Earned amount (₹)', width: 130, align: 'right' },
      ],
      [
        ...earningRows.map((row) => [
          { text: row[0] },
          { text: row[1], alignment: 'right' as const },
        ]),
        [
          { text: 'Gross wages payable', bold: true, fontSize: 9.5 },
          {
            text: formatInr(Number(slip.gross_earnings)),
            bold: true,
            fontSize: 9.5,
            alignment: 'right',
          },
        ],
      ],
    ),
    sectionTitle('Total attendance'),
    kvTable([
      ['Payable days', String(Number(slip.payable_days))],
      ['Loss-of-pay days', String(Number(slip.lop_days))],
      ['Paid days', String(Number(slip.paid_days))],
      [
        'Days worked',
        slip.days_worked == null ? '—' : String(Number(slip.days_worked)),
      ],
      ['Overtime', '₹0.00'],
    ]),
    // 23-13: the leave balances as of the pay-period's last day, frozen in
    // the snapshot. Omitted entirely when the run captured nothing (every
    // type disabled or none accrues) — a slip never renders an empty table.
    ...(leaveBalanceRows.length > 0
      ? [
          sectionTitle('Leave balances'),
          dataTable(
            [
              { header: 'Leave type', width: '*' },
              { header: 'Accrued', width: 80, align: 'right' },
              { header: 'Availed', width: 80, align: 'right' },
              { header: 'Carried forward', width: 110, align: 'right' },
              { header: 'Balance', width: 80, align: 'right' },
            ],
            leaveBalanceRows.map((row) => [
              { text: row.name },
              { text: days(row.accrued), alignment: 'right' as const },
              { text: days(row.availed), alignment: 'right' as const },
              { text: days(row.carryForward), alignment: 'right' as const },
              { text: days(row.remaining), alignment: 'right' as const },
            ]),
          ),
        ]
      : []),
    sectionTitle('Deductions'),
    dataTable(
      [
        { header: 'Deduction', width: '*' },
        { header: 'Amount (₹)', width: 130, align: 'right' },
      ],
      deductionRows.map((row, index) => [
        {
          text: row[0],
          bold: index === deductionRows.length - 1,
        },
        {
          text: row[1],
          alignment: 'right' as const,
          bold: index === deductionRows.length - 1,
        },
      ]),
    ),
    ...(slip.extras_note &&
    (Number(slip.extras_note.recoveredThisMonth ?? 0) > 0 ||
      Number(slip.extras_note.carriedToNextRun ?? 0) > 0)
      ? [
          {
            text: extrasNoteSentence(slip.extras_note),
            fontSize: 8.5,
            color: brand.textMuted,
            margin: margins(0, 6, 0, 0),
          },
        ]
      : []),
    {
      table: {
        widths: ['*', 150],
        body: [
          [
            {
              text: 'Net wages paid',
              bold: true,
              fontSize: 11,
              color: gray[0],
              fillColor: brand.primary,
            },
            {
              text: `₹${formatInr(Number(slip.net_wages))}`,
              bold: true,
              fontSize: 11,
              color: gray[0],
              fillColor: brand.primary,
              alignment: 'right',
            },
          ],
        ],
      },
      layout: {
        hLineStyle: () => null,
        vLineStyle: () => null,
        paddingLeft: () => 8,
        paddingRight: () => 8,
        paddingTop: () => 7,
        paddingBottom: () => 7,
      },
      margin: margins(0, 6, 0, 0),
    },
    {
      text: `Slip ${slip.slip_number} · generated from the payroll snapshot for ${slip.salary_period} — the amounts are final for the run that issued this slip.`,
      fontSize: 8,
      color: brand.textMuted,
      margin: margins(0, 12, 0, 0),
    },
  ];

  return {
    pageSize: 'A4',
    pageMargins: [
      PAGE_MARGINS.left,
      PAGE_MARGINS.top,
      PAGE_MARGINS.right,
      PAGE_MARGINS.bottom,
    ],
    defaultStyle: {
      font: FONT_FAMILY,
      fontSize: 9.5,
      color: brand.textBody,
    },
    footer: pageFooter('Private — contains employee wage details'),
    content,
  };
}
