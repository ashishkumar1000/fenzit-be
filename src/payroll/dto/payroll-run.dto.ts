import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsString,
  Matches,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class PostPayrollRunDto {
  @ApiProperty({
    example: '2026-10',
    description:
      "The month to run, YYYY-MM. Accepted only for the company's salary month (the oldest unlocked month from its first salary month), and only once that month has ended (tenant time) — each refusal carries its plain-English reason.",
  })
  @Transform(trim)
  @IsString({ message: 'month must be text' })
  @IsNotEmpty({ message: 'month must not be empty' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'month must be a real month written as YYYY-MM',
  })
  month!: string;
}

/** The money a completed run paid, summed from the payslips it created (never
 *  recomputed). Plain money text — digits with 2 decimals, never a float. */
export class PayrollRunSummaryTotalsView {
  @ApiProperty({
    example: '245300.00',
    description:
      "The month's total net pay — what the employees are actually paid, and the figure the approve and lock dialogs show the owner.",
  })
  netPay: string;

  @ApiProperty({
    example: '289150.00',
    description: "The month's total gross earnings across the run's payslips.",
  })
  grossEarnings: string;

  @ApiProperty({
    example: '43850.00',
    description:
      'Everything deducted from those gross earnings (PF, ESI, TDS, salary heads, recoveries) — netPay = grossEarnings − totalDeductions.',
  })
  totalDeductions: string;
}

/** The stored run summary (jsonb), present once a run completes. */
export class PayrollRunSummaryView {
  @ApiProperty({ example: '2026-10' })
  month: string;

  @ApiProperty({ example: 19 })
  employees: number;

  @ApiProperty({ example: 19, description: 'The payslips this run wrote.' })
  payslips: number;

  @ApiProperty({
    type: PayrollRunSummaryTotalsView,
    nullable: true,
    description:
      'The money this run paid. An all-skipped run reports 0.00 totals (it paid nothing); null only for a run stored before totals were recorded.',
  })
  totals: PayrollRunSummaryTotalsView | null;

  @ApiProperty({
    type: Object,
    isArray: true,
    description:
      'The employees the run left out: { employee, userId?, reason, detail }.',
  })
  skips: Record<string, unknown>[];

  @ApiProperty({ type: [String] })
  warnings: string[];

  @ApiProperty({
    type: Object,
    description: 'Extra payments: staged, applied and the orphaned lines.',
  })
  offCycle: Record<string, unknown>;

  @ApiProperty({
    type: Object,
    description: 'Recovery balances before/after the run and what it raised.',
  })
  recovery: Record<string, unknown>;

  @ApiProperty({
    example: 'fixed-26',
    description: 'The divisor the run used (fixed-26, fixed-30 or calendar).',
  })
  divisor: string;

  @ApiProperty({
    enum: ['no_employees'],
    required: false,
    description:
      'Only the zero-employee completion carries this marker; absent otherwise.',
  })
  status?: 'no_employees';
}

export class PayrollRunView {
  @ApiProperty({ example: '9f6ad6cd-0f2e-4d9a-9c6d-6f0d1a2b3c4d' })
  id: string;

  @ApiProperty({ example: '2026-10' })
  month: string;

  @ApiProperty({
    enum: ['queued', 'running', 'completed', 'failed'],
    description: 'failed is terminal and retryable — re-POST the month',
  })
  status: string;

  @ApiProperty({
    type: PayrollRunSummaryView,
    nullable: true,
    description:
      'Present once completed: the money totals, skips, warnings, recovery balances.',
  })
  summary: PayrollRunSummaryView | null;

  @ApiProperty({
    nullable: true,
    description: 'Why the run failed (plain English, never DB text).',
  })
  errorMessage: string | null;

  @ApiProperty({ nullable: true })
  startedAt: string | null;

  @ApiProperty({ nullable: true })
  finishedAt: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The owner who approved this run (28-19); null while unapproved. A re-run is a new, unapproved run.',
  })
  approvedBy: string | null;

  @ApiProperty({ type: String, nullable: true })
  approvedByName: string | null;

  @ApiProperty({ type: String, nullable: true })
  approvedAt: string | null;

  @ApiProperty({
    type: Boolean,
    description:
      "True when the company has locked this run's month. Answered by list and status; a run just queued is always in an unlocked month.",
  })
  monthLocked: boolean;
}

export class PutPayrollRunOverrideDto {
  @ApiProperty({
    example: '2026-10',
    description:
      'The salary period the override applies to — one employee, one period.',
  })
  @Transform(trim)
  @IsString({ message: 'month must be text' })
  @IsNotEmpty({ message: 'month must not be empty' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'month must be a real month written as YYYY-MM',
  })
  month!: string;

  @ApiProperty({
    enum: ['pf_employee', 'esi_employee', 'tds'],
    description: 'Which computed amount the override replaces.',
  })
  @Transform(trim)
  @IsIn(['pf_employee', 'esi_employee', 'tds'], {
    message: 'field must be pf_employee, esi_employee or tds',
  })
  field!: string;

  @ApiProperty({
    example: '12000.00',
    description:
      'The amount to pay instead, as money text (digits, at most 2 decimals).',
  })
  @Transform(trim)
  @IsString({ message: 'amount must be text' })
  @IsNotEmpty({ message: 'amount must not be empty' })
  @Matches(/^\d{1,12}(\.\d{1,2})?$/, {
    message: 'amount must be money text — digits with at most 2 decimals',
  })
  amount!: string;

  @ApiProperty({
    example: true,
    description:
      'The employer-liability acknowledgment — the run pays the overridden amount and the employer carries the statutory exposure. Must be true.',
  })
  @IsBoolean({ message: 'acknowledgedLiability must be true' })
  acknowledgedLiability!: boolean;
}

export class PayrollRunOverrideRowView {
  @ApiProperty({
    example: '37cd7175-24a2-4775-82d7-264f868dff28',
    nullable: true,
    description:
      'The employee behind the override; null once their membership has gone.',
  })
  userId: string | null;

  @ApiProperty({ example: 'Asha Verma' })
  employeeName: string;

  @ApiProperty({ example: 'EMP-101', nullable: true })
  employeeCode: string | null;

  @ApiProperty({ enum: ['pf_employee', 'esi_employee', 'tds'] })
  field: string;

  @ApiProperty({ example: '12000.00' })
  amount: string;

  @ApiProperty({ example: '2026-11-18T10:00:00.000Z' })
  updatedAt: string;
}

export class PayrollRunOverrideListView {
  @ApiProperty({ example: '2026-11' })
  month: string;

  @ApiProperty({ type: [PayrollRunOverrideRowView] })
  overrides: PayrollRunOverrideRowView[];
}

export class PayrollRunOverrideView {
  @ApiProperty({ example: '2026-10' })
  month: string;

  @ApiProperty({ enum: ['pf_employee', 'esi_employee', 'tds'] })
  field: string;

  @ApiProperty({ example: '12000.00' })
  amount: string;

  @ApiProperty({ example: '2026-11-18T10:00:00.000Z' })
  updatedAt: string;
}
