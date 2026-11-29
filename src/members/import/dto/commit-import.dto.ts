import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsIn,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { MAX_ROWS } from '../employee-import.columns';
import { ImportRowDto } from './validate-import.dto';

/** Body of POST /members/import/commit: the reviewed rows and how to invite them. */
export class CommitImportDto {
  @ApiProperty({ example: 'employees.xlsx' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  fileName!: string;

  @ApiProperty({
    enum: ['now', 'later'],
    description: 'now = send invite SMS; later = no SMS',
  })
  @IsIn(['now', 'later'])
  inviteMode!: 'now' | 'later';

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
