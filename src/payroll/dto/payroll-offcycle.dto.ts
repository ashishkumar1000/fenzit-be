import { ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const REPEAT_COUNT_MESSAGE =
  'Repeat for 2 to 12 months. To add it for one month only, leave Repeat off.';

export const OFF_CYCLE_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export class CreateOffCycleLineDto {
  @ApiProperty({ format: 'uuid' })
  // 'loose' — never '4'/'all' (Story 1 trap; see attendance/dto/leave.dto.ts)
  @IsUUID('loose')
  membershipId!: string;

  @ApiProperty({ example: '2026-10' })
  @Matches(OFF_CYCLE_MONTH_PATTERN, {
    message: 'month must be a real month written as YYYY-MM',
  })
  month!: string;

  @ApiProperty({ example: 'Festival bonus', maxLength: 80 })
  @IsString()
  @MinLength(1, { message: 'label is required' })
  @MaxLength(80, {
    message: 'label must be at most 80 characters',
  })
  label!: string;

  @ApiProperty({
    example: 5000,
    description:
      'Positive = earning (bonus, arrear, correction); negative = recovery (needs the employer-liability acknowledgment); never zero. A recovery cannot be more than the employee’s pay for the month (structure total plus the month’s earnings, staged and applied lines both counted); the refusal says the most that can be recovered.',
  })
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'amount must be a number with at most 2 decimal places' },
  )
  amount!: number;

  @ApiProperty({
    enum: ['wage', 'bonus'],
    default: 'bonus',
    description:
      'Treatment of an earning: wage = salary owed from an earlier month (PF applies), bonus = no PF. Ignored on a negative amount: a recovery is always stored as bonus.',
  })
  @IsOptional()
  @IsIn(['wage', 'bonus'])
  tag?: 'wage' | 'bonus';

  @ApiProperty({
    default: false,
    description:
      'The employer-liability acknowledgment — REQUIRED for a negative (recovery) line, ignored otherwise.',
  })
  @IsOptional()
  @IsBoolean()
  acknowledged?: boolean;

  @ApiProperty({
    required: false,
    minimum: 2,
    maximum: 12,
    description:
      'Repeat every month: how many months, 2 to 12, counting the first. The first month must be the current salary month. Creates one separate line per month; the response is { lines }.',
  })
  @IsOptional()
  @IsInt({ message: REPEAT_COUNT_MESSAGE })
  @Min(2, { message: REPEAT_COUNT_MESSAGE })
  @Max(12, { message: REPEAT_COUNT_MESSAGE })
  repeatMonths?: number;
}

export class UpdateOffCycleLineDto {
  @ApiProperty({ required: false, format: 'uuid' })
  @IsOptional()
  @IsUUID('loose') // never '4'/'all' (Story 1 trap; see leave.dto.ts)
  membershipId?: string;

  @ApiProperty({ required: false, example: '2026-11' })
  @IsOptional()
  @Matches(OFF_CYCLE_MONTH_PATTERN, {
    message: 'month must be a real month written as YYYY-MM',
  })
  month?: string;

  @ApiProperty({ required: false, example: 'Festival bonus', maxLength: 80 })
  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'label is required' })
  @MaxLength(80, {
    message: 'label must be at most 80 characters',
  })
  label?: string;

  @ApiProperty({
    required: false,
    example: 5000,
    description:
      'A recovery cannot be more than the employee’s pay for the month (structure total plus the month’s earnings, staged and applied lines both counted); the refusal says the most that can be recovered.',
  })
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'amount must be a number with at most 2 decimal places' },
  )
  amount?: number;

  @ApiProperty({
    required: false,
    enum: ['wage', 'bonus'],
    description:
      'Treatment of an earning: wage = salary owed from an earlier month (PF applies), bonus = no PF. Ignored on a negative amount: a recovery is always stored as bonus.',
  })
  @IsOptional()
  @IsIn(['wage', 'bonus'])
  tag?: 'wage' | 'bonus';

  @ApiProperty({
    required: false,
    default: false,
    description:
      'Required for a NEW negative amount; an edit that leaves a recovery’s amount unchanged keeps its stored acknowledgment and does not re-ask.',
  })
  @IsOptional()
  @IsBoolean()
  acknowledged?: boolean;
}

/** The rolling facts of a repeat, shown on every one of its lines. */
export class RepeatSummaryView {
  @ApiProperty({ example: '2027-04' })
  lastMonth!: string;

  @ApiProperty({ example: 6 })
  stagedLeft!: number;

  @ApiProperty({ example: '2027-01', nullable: true })
  nextStagedMonth!: string | null;
}

export class OffCycleLineView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  membershipId!: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description: "The employee's user id (for links and filters).",
  })
  employeeUserId!: string | null;

  @ApiProperty({
    nullable: true,
    description: 'The employee the extra payment pays (or recovers from).',
  })
  employeeName!: string | null;

  @ApiProperty({ example: '2026-10' })
  month!: string;

  @ApiProperty({ example: 'Festival bonus' })
  label!: string;

  @ApiProperty({
    example: 5000,
    description: 'Signed: positive = earning, negative = recovery.',
  })
  amount!: number;

  @ApiProperty({
    enum: ['wage', 'bonus'],
    description:
      'A recovery is always stored as bonus; an earning keeps the requested tag.',
  })
  tag!: 'wage' | 'bonus';

  @ApiProperty({
    enum: ['staged', 'applied'],
    description:
      'staged = waiting for its month to run (or orphaned — the run skipped its employee); applied = on the month payslips.',
  })
  status!: 'staged' | 'applied';

  @ApiProperty({
    description:
      'True for a recovery (a negative amount), which always carries the employer-liability acknowledgment. False for an earning.',
  })
  acknowledged!: boolean;

  @ApiProperty({ description: 'When the line was staged.' })
  createdAt!: string;

  @ApiProperty({ description: 'When the line was last changed.' })
  updatedAt!: string;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description:
      'Shared by every month of one repeating extra payment. Null for a one-month payment.',
  })
  repeatGroupId!: string | null;

  @ApiProperty({
    type: RepeatSummaryView,
    nullable: true,
    description:
      'For a repeating extra payment: its last month, how many months are still staged, and the next staged month.',
  })
  repeatSummary!: RepeatSummaryView | null;

  @ApiProperty({
    nullable: true,
    description:
      'Set when the employee left before this month starts: the run skips this payment until it is cancelled or included in a run.',
  })
  employeeLeftOn!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'For a Staged line: one plain sentence when the salary run will skip it (the employee is no longer active, left before the month, has no joining date, or joins after the month). Null otherwise, or when the employee could not be read. Structure and attendance-enrolment skips are not covered: the run summary names those.',
  })
  runSkipReason!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'For an Applied recovery: what its payslip actually deducted (the floor can take less). Null for a staged line, an earning, or a payslip written before this field existed.',
  })
  recoveredAmount!: number | null;
}

/** The batch response when `repeatMonths` is sent. */
export class RepeatedOffCycleLinesView {
  @ApiProperty({ type: [OffCycleLineView] })
  lines!: OffCycleLineView[];
}
