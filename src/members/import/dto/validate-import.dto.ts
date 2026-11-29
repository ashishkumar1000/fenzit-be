import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_CELL_CHARS, MAX_ROWS } from '../employee-import.columns';

/** One row of the review screen. `rowNumber` is the stable id; the cell keys mirror the catalogue. */
export class ImportRowDto {
  @ApiProperty({
    description: 'The original sheet row number (stable id).',
    example: 2,
  })
  @IsInt()
  @Min(2)
  @Max(1_000_000)
  rowNumber!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  fullName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  mobile?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  role?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  reportsTo?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  skills?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  employeeCode?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  designation?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  department?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  dateOfJoining?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  office?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  dateOfBirth?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  fathersName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  mothersName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  spousesName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  pan?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  uan?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  pfAccount?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  bankAccount?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  ifsc?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(MAX_CELL_CHARS)
  bankName?: string;
}

/** Body of POST /members/import/validate: the rows still on the review screen. */
export class ValidateImportDto {
  @ApiProperty({ type: [ImportRowDto], maxItems: MAX_ROWS })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ArrayUnique((r: ImportRowDto) => r.rowNumber, {
    message: 'Each row must have its own rowNumber.',
  })
  @ValidateNested({ each: true })
  @Type(() => ImportRowDto)
  rows!: ImportRowDto[];
}
