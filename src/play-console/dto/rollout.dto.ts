import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';

export const ROLLOUT_ACTIONS = [
  'set_fraction',
  'halt',
  'resume',
  'complete',
] as const;

export class RolloutDto {
  @ApiProperty({ enum: ROLLOUT_ACTIONS })
  @IsIn(ROLLOUT_ACTIONS)
  action: (typeof ROLLOUT_ACTIONS)[number];

  @ApiPropertyOptional({
    example: 0.5,
    description: 'Share of users, 0.01 to 0.99',
  })
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  @Max(0.99)
  userFraction?: number;

  @ApiProperty({
    example: 10410,
    description: 'The release the page was showing',
  })
  @IsInt()
  @Min(1)
  expectedVersionCode: number;
}
