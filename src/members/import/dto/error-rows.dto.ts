import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  ValidateNested,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { MAX_ROWS } from '../employee-import.columns';
import { ImportRowDto } from './validate-import.dto';

/** Body of POST /members/import/error-rows: the rows still on the review screen. */
export class ErrorRowsDto {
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
