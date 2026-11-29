import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class ReviewsQueryDto {
  @ApiPropertyOptional({
    example: '1,2',
    description: 'Star ratings to include',
  })
  @IsOptional()
  @Matches(/^[1-5](,[1-5]){0,4}$/, { message: 'stars must look like 1,2' })
  stars?: string;

  @ApiPropertyOptional({
    description: 'false = only reviews with no reply yet',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  replied?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647) // integer column
  versionCode?: number;

  @ApiPropertyOptional({ description: 'Search in the review text' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @ApiPropertyOptional({ default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
