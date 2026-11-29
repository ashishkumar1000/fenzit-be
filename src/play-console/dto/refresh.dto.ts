import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsIn, IsOptional } from 'class-validator';
import { SYNC_KINDS } from '../sync/play-sync.service';

export class RefreshDto {
  @ApiPropertyOptional({
    enum: SYNC_KINDS,
    isArray: true,
    description: 'Default: all',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(SYNC_KINDS, { each: true })
  kinds?: Array<(typeof SYNC_KINDS)[number]>;
}
