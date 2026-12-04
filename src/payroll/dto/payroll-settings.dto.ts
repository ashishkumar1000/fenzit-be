import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString } from 'class-validator';

/**
 * Payroll settings and month-status DTOs (28-3). The divisor is one company
 * setting with no history; the service validates the value so the refusal
 * can list the choices in plain words.
 */
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export const DIVISOR_CONVENTIONS = [
  'calendar',
  'fixed-30',
  'fixed-26',
] as const;
export type DivisorConvention = (typeof DIVISOR_CONVENTIONS)[number];

export const REMINDER_PHASES = ['due', 'awaitingLock', 'overdue'] as const;
export type ReminderPhase = (typeof REMINDER_PHASES)[number];

export class PutPayrollSettingsDto {
  @ApiProperty({
    enum: DIVISOR_CONVENTIONS,
    example: 'fixed-26',
    description:
      "How a day's pay is worked out: fixed-26 (the default), fixed-30, or calendar (the real days in the month). Used by the next run of the salary month; locked payslips keep their snapshot.",
  })
  @Transform(trim)
  @IsString({ message: 'divisorConvention must be text' })
  divisorConvention!: string;
}

export class PayrollSettingsView {
  @ApiProperty({ enum: DIVISOR_CONVENTIONS, example: 'fixed-26' })
  divisorConvention: DivisorConvention;

  @ApiProperty({
    example: '2026-11',
    nullable: true,
    description:
      "The company's first salary month — the month before its first run. Null until the first run.",
  })
  firstSalaryMonth: string | null;

  @ApiProperty({
    example: '2026-12-03T10:00:00.000Z',
    nullable: true,
    description: 'When the settings last changed. Null when never saved.',
  })
  updatedAt: string | null;
}

/** Extra payments still waiting in the month (28-11). */
export class StagedExtrasView {
  @ApiProperty({
    example: 1,
    description: 'How many extra payments are still Staged in this month.',
  })
  count: number;

  @ApiProperty({
    example: 0,
    description:
      "Of `count`, the ones added after the month's last completed run (run again to include them). The rest, `count - notInLastRun`, were skipped by that run (fix the Employee record and run again, or cancel). 0 before the first run.",
  })
  notInLastRun: number;
}

export class ApprovalView {
  @ApiProperty({
    enum: ['none', 'pending', 'approved'],
    description:
      "none: no completed run. pending: a run waits for the owner (or an extra payment was added after the approval — run again). approved: the owner approved the month's latest run.",
  })
  state: 'none' | 'pending' | 'approved';

  @ApiProperty({ type: String, nullable: true })
  approvedAt: string | null;

  @ApiProperty({ type: String, nullable: true })
  approvedByName: string | null;

  @ApiProperty({
    description:
      'Whether the person asking can approve this month right now (only the owner; every lock rule except the approval itself, so false while an extra payment waits outside the run).',
  })
  canApprove: boolean;
}

/** What one month looks like for payroll, as the month-status API answers. */
export class PayrollMonthStatusView {
  @ApiProperty({ example: '2026-11' })
  month: string;

  @ApiProperty({
    example: '2026-11',
    description:
      'The salary month: the oldest unlocked month from the first salary month (the month before today for a company that has never run). Always set, even before the month has ended.',
  })
  runnableMonth: string;

  @ApiProperty({
    example: true,
    description: 'Whether this month can be run today.',
  })
  canRun: boolean;

  @ApiProperty({
    example: 'You can run December from 1 January',
    nullable: true,
    description:
      'Why this month cannot be run today, in plain words. Null when it can.',
  })
  runBlockedReason: string | null;

  @ApiProperty({
    enum: REMINDER_PHASES,
    nullable: true,
    description:
      'The salary month reminder: due (1st-7th, not run), awaitingLock (1st-7th, run, not locked), overdue (from the 8th, not locked). Null before the salary month has ended.',
  })
  reminderPhase: ReminderPhase | null;

  @ApiProperty({
    example: 2,
    description: 'Leave requests with a pending day in the salary month.',
  })
  pendingLeaveRequests: number;

  @ApiProperty({
    example: 1,
    description:
      'Past days in the salary month with a check-in and no check-out (and no status correction).',
  })
  missingCheckouts: number;

  @ApiProperty({ enum: DIVISOR_CONVENTIONS, example: 'fixed-26' })
  divisorConvention: DivisorConvention;

  @ApiProperty({
    enum: DIVISOR_CONVENTIONS,
    nullable: true,
    description:
      "The divisor this month's latest completed run used. Null when it has none.",
  })
  lastRunDivisor: DivisorConvention | null;

  @ApiProperty({
    type: ApprovalView,
    description:
      "The owner's approval of the month's latest run (28-19). Lock needs it.",
  })
  approval: ApprovalView;

  @ApiProperty({
    description:
      'Whether the person asking can lock this month right now. Only the company owner can, and only for the salary month once it has ended with a completed run on the current divisor and no Staged extra payment.',
  })
  canLock: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Plain text: why this month cannot be locked right now (including "Only {owner} can lock salary", and the staged-extra-payment sentence). Null when canLock.',
  })
  lockBlockedReason: string | null;

  @ApiProperty({
    type: StagedExtrasView,
    description:
      'Extra payments still Staged for this month. The month cannot be locked while any is Staged (run again so it is included, or cancel it).',
  })
  stagedExtras: StagedExtrasView;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The company owner's name, the only person who can lock. Null when the company has no owner.",
  })
  ownerName: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: null,
    description: 'Always null — there is no cut-off (kept for older consoles).',
  })
  cutoffDay: null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: null,
    description:
      'Always null — there is no pay date (kept for older consoles).',
  })
  payDate: null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'Always null — there is no dated calendar (kept for older consoles).',
  })
  effectiveFrom: null;

  @ApiProperty({
    example: false,
    description: 'True once the month is locked.',
  })
  locked: boolean;

  @ApiProperty({
    example: '2026-10',
    nullable: true,
    description:
      "The company's first salary month. Null when salary has never been run.",
  })
  firstPayrollMonth: string | null;

  @ApiProperty({
    example:
      'September 2026 was paid outside Fenzit — the first salary month is October 2026',
    nullable: true,
    description:
      'Why this month has no Fenzit payroll history (never run, or before the first salary month). Null otherwise.',
  })
  notRunnableReason: string | null;
}
