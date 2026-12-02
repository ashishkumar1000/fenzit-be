import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { trim } from '../../common/utils/trim.transformer';
import { EMPLOYMENT_FIELD_MAX } from '../../members/employment-rules';

/**
 * The caller's own profile — the person's own row plus the personal columns
 * of their membership. Every field is optional; a key present means "set it",
 * absent means "leave it alone", and null (or an empty string for the text
 * fields) clears it. At least one key must be present.
 *
 * Deliberately absent: phone, employee code, role, status, joining date,
 * company, PAN, PF, UAN and bank. The global validation pipe strips unknown
 * keys, so a tampered body can never write them through this route.
 */

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_NAME = 100;
const MAX_EMAIL = 254;

export class UpdateProfileDto {
  @ApiPropertyOptional({
    example: 'Priya Sharma',
    description: "The caller's own display name",
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  // `null` is refused explicitly: @IsOptional would let it through and clear
  // the name, which leaves a nameless person in the roster and member lists.
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(MAX_NAME)
  name?: string;

  @ApiPropertyOptional({
    example: 'priya@example.com',
    nullable: true,
    maxLength: MAX_EMAIL,
    description:
      'Login email. Saved lowercase; one email belongs to one person. ' +
      'null or "" clears it.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() || null : value,
  )
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(MAX_EMAIL)
  email?: string | null;

  @ApiPropertyOptional({
    example: '1995-04-12',
    nullable: true,
    format: 'date',
    description: 'Date of birth; must give an age of at least 14.',
  })
  @IsOptional()
  @Transform(trim)
  @Matches(DATE_SHAPE, {
    message: 'dateOfBirth must be a real calendar date written as YYYY-MM-DD',
  })
  dateOfBirth?: string | null;

  @ApiPropertyOptional({ example: 'Ramesh Sharma', nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(EMPLOYMENT_FIELD_MAX.fatherName)
  fatherName?: string | null;

  @ApiPropertyOptional({ example: 'Sunita Sharma', nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(EMPLOYMENT_FIELD_MAX.motherName)
  motherName?: string | null;

  @ApiPropertyOptional({ example: 'Meera Sharma', nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(EMPLOYMENT_FIELD_MAX.spouseName)
  spouseName?: string | null;

  @ApiPropertyOptional({ example: 'Field Technician', nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(EMPLOYMENT_FIELD_MAX.designation)
  designation?: string | null;

  @ApiPropertyOptional({ example: 'Field Operations', nullable: true })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(EMPLOYMENT_FIELD_MAX.department)
  department?: string | null;
}
