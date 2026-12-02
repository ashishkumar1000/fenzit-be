import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { GSTIN_PATTERN } from '../../common/validators/gstin';

/** Upper bound on how many business types one company can pick. */
export const MAX_BUSINESS_TYPES_PER_COMPANY = 10;

/** Longest text a company detail field accepts. */
const MAX_COMPANY_NAME = 120;
const MAX_ADDRESS = 500;
const MAX_UPI_VPA = 100;

/** Trimmed text, with an empty string turned into a clear. */
const trimOrClear = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || null : value;

/**
 * Owner-only company details. Every field is optional; a field that is absent
 * is left as it is. `gstin: null` (or an empty string) clears the GSTIN;
 * `address` and `upiVpa` clear the same way; `companyName` can never be blank.
 */
export class UpdateCompanyDto {
  @ApiPropertyOptional({
    example: 'Jobzo Services Pvt Ltd',
    maxLength: MAX_COMPANY_NAME,
    description: 'The company name shown in the console and on reports.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1, { message: 'companyName must not be empty' })
  @MaxLength(MAX_COMPANY_NAME, {
    message: `companyName must be at most ${MAX_COMPANY_NAME} characters`,
  })
  companyName?: string;

  @ApiPropertyOptional({
    example: '12 MG Road, Bengaluru 560001',
    nullable: true,
    maxLength: MAX_ADDRESS,
    description: 'Address printed on reports. null or "" clears it.',
  })
  @IsOptional()
  @Transform(trimOrClear)
  @IsString()
  @MaxLength(MAX_ADDRESS, {
    message: `address must be at most ${MAX_ADDRESS} characters`,
  })
  address?: string | null;

  @ApiPropertyOptional({
    example: 'jobzo@upi',
    nullable: true,
    maxLength: MAX_UPI_VPA,
    description: 'UPI ID shown on reports. null or "" clears it.',
  })
  @IsOptional()
  @Transform(trimOrClear)
  @IsString()
  @MaxLength(MAX_UPI_VPA, {
    message: `upiVpa must be at most ${MAX_UPI_VPA} characters`,
  })
  upiVpa?: string | null;

  @ApiPropertyOptional({
    example: '29ABCDE1234F1Z5',
    nullable: true,
    description: 'GST number, 15 characters. Send null or "" to clear it.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || null : value,
  )
  @IsString()
  @Matches(GSTIN_PATTERN, { message: 'Invalid GSTIN format' })
  gstin?: string | null;

  @ApiPropertyOptional({
    type: [String],
    example: ['ac_hvac', 'electrical'],
    description:
      'Business type codes from GET /business-types. Replaces the whole set.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'Pick at least one business type' })
  @ArrayMaxSize(MAX_BUSINESS_TYPES_PER_COMPANY, {
    message: `Pick at most ${MAX_BUSINESS_TYPES_PER_COMPANY} business types`,
  })
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^[a-z][a-z0-9_]*$/, { each: true })
  businessTypeCodes?: string[];
}
