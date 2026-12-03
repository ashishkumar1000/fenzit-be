import { ApiProperty } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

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
}
