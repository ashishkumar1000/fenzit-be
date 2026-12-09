import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsString,
  Matches,
  Validate,
} from 'class-validator';
import { PayrollCalendarDateConstraint } from './salary-structures.dto';
import { FLAT_AMOUNT_SHAPE } from './payroll-deductions.dto';
import { ESI_ROUNDINGS, ESI_WAGE_BASES } from '../esi-statutory';
import type { EsiRounding, EsiWageBase } from '../esi-statutory';

/**
 * ESI config and exclusion DTOs. One PUT writes the WHOLE dated revision —
 * the switch and every rule — so a saved row never depends on an earlier one.
 */
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** A percentage 0–100 with up to 4 decimals ("0.75", "3.2500"). */
export const ESI_RATE_SHAPE = /^(100(\.0{1,4})?|\d{1,2}(\.\d{1,4})?)$/;

export class PutPayrollEsiConfigDto {
  @ApiProperty({
    example: '2026-12-01',
    description:
      'Month-start effective dating: the revision governs the first run month whose first day is on/after this date. Saving the same date again REPLACES that dated revision.',
  })
  @Transform(trim)
  @IsString({ message: 'effectiveFrom must be text' })
  @IsNotEmpty({ message: 'effectiveFrom must not be empty' })
  @Validate(PayrollCalendarDateConstraint)
  effectiveFrom!: string;

  @ApiProperty({
    example: true,
    description:
      'Whether the company deducts ESI from this date. A covered month deducts only for employees with an ESI (IP) number who are not excluded and are under the wage ceiling.',
  })
  @IsBoolean({ message: 'covered must be true or false' })
  covered!: boolean;

  @ApiProperty({ example: '0.7500', description: 'Employee share, percent.' })
  @Transform(trim)
  @IsString({ message: 'employeeRate must be text' })
  @Matches(ESI_RATE_SHAPE, {
    message:
      'employeeRate must be a percentage from 0 to 100 (up to 4 decimals)',
  })
  employeeRate!: string;

  @ApiProperty({ example: '3.2500', description: 'Employer share, percent.' })
  @Transform(trim)
  @IsString({ message: 'employerRate must be text' })
  @Matches(ESI_RATE_SHAPE, {
    message:
      'employerRate must be a percentage from 0 to 100 (up to 4 decimals)',
  })
  employerRate!: string;

  @ApiProperty({
    example: '21000.00',
    description:
      'Monthly wage ceiling: an employee whose full-month wage is above it is not covered.',
  })
  @Transform(trim)
  @IsString({ message: 'wageCeiling must be text' })
  @Matches(FLAT_AMOUNT_SHAPE, {
    message: 'wageCeiling must be money like 21000.00',
  })
  wageCeiling!: string;

  @ApiProperty({
    example: '176.00',
    description:
      'Average daily wage at or below which the employee share is waived (the employer still pays). 0 turns the exemption off.',
  })
  @Transform(trim)
  @IsString({ message: 'dailyWageExemption must be text' })
  @Matches(FLAT_AMOUNT_SHAPE, {
    message: 'dailyWageExemption must be money like 176.00',
  })
  dailyWageExemption!: string;

  @ApiProperty({ enum: ESI_WAGE_BASES, example: 'basic' })
  @Transform(trim)
  @IsIn(ESI_WAGE_BASES, { message: 'wageBase must be gross or basic' })
  wageBase!: EsiWageBase;

  @ApiProperty({ enum: ESI_ROUNDINGS, example: 'up' })
  @Transform(trim)
  @IsIn(ESI_ROUNDINGS, {
    message: 'rounding must be up, nearest or none',
  })
  rounding!: EsiRounding;
}

/** One dated ESI revision as the API answers it. */
export class PayrollEsiConfigView {
  @ApiProperty({ example: '2026-12-01' })
  effectiveFrom: string;

  @ApiProperty({ example: true })
  covered: boolean;

  @ApiProperty({ example: '0.7500' })
  employeeRate: string;

  @ApiProperty({ example: '3.2500' })
  employerRate: string;

  @ApiProperty({ example: '21000.00' })
  wageCeiling: string;

  @ApiProperty({ example: '176.00' })
  dailyWageExemption: string;

  @ApiProperty({ enum: ESI_WAGE_BASES })
  wageBase: EsiWageBase;

  @ApiProperty({ enum: ESI_ROUNDINGS })
  rounding: EsiRounding;

  @ApiProperty({ example: '2026-12-09T10:00:00.000Z' })
  updatedAt: string;
}

/** The government's figures the owner starts from (code constant). */
export class PayrollEsiDefaultsView {
  @ApiProperty({ example: '0.7500' })
  employeeRate: string;

  @ApiProperty({ example: '3.2500' })
  employerRate: string;

  @ApiProperty({ example: '21000.00' })
  wageCeiling: string;

  @ApiProperty({ example: '176.00' })
  dailyWageExemption: string;

  @ApiProperty({ enum: ESI_WAGE_BASES })
  wageBase: EsiWageBase;

  @ApiProperty({ enum: ESI_ROUNDINGS })
  rounding: EsiRounding;
}

export class PayrollEsiConfigListView {
  @ApiProperty({
    type: [PayrollEsiConfigView],
    description:
      'Dated revisions, oldest first. Empty means ESI is off for everyone.',
  })
  rows: PayrollEsiConfigView[];

  @ApiProperty({ type: PayrollEsiDefaultsView })
  defaults: PayrollEsiDefaultsView;
}

export class PutPayrollEsiExclusionDto {
  @ApiProperty({
    example: true,
    description:
      'Mark this employee not covered by ESI. Refused unless the employee has an ESI (IP) number — everyone else is never deducted anyway.',
  })
  @IsBoolean({ message: 'excluded must be true or false' })
  excluded!: boolean;
}

export class PayrollEsiExclusionView {
  @ApiProperty({
    example: false,
    description: 'False when no exclusion row exists.',
  })
  excluded: boolean;

  @ApiProperty({
    example: '2026-12-09T10:00:00.000Z',
    description: 'The 1970 epoch means "no exclusion row exists".',
  })
  updatedAt: string;
}

export class PayrollEsiExclusionsView {
  @ApiProperty({
    description:
      'Membership ids currently stopped from ESI (all carry an ESI number).',
  })
  membershipIds: string[];

  @ApiProperty({
    description:
      'Membership ids carrying an ESI number — deducted when covered, and may be stopped.',
  })
  configuredMembershipIds: string[];

  @ApiProperty({
    description:
      'Membership ids with no ESI number. ESI can never be deducted from them.',
  })
  missingEsiNumberMembershipIds: string[];
}
