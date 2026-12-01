import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  ValidateIf,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { APP_MODULE_KEYS, type AppModuleKey } from '../app-modules.types';

export class SetCompanyAppModuleDto {
  @ApiProperty({ enum: APP_MODULE_KEYS })
  @IsIn(APP_MODULE_KEYS, { message: 'moduleKey must be a known component' })
  moduleKey: AppModuleKey;

  @ApiProperty({
    description: 'Whether the component is available to the whole company.',
  })
  @IsBoolean({ message: 'enabled must be true or false' })
  enabled: boolean;
}

export class SetMemberAppModuleDto {
  @ApiProperty({ enum: APP_MODULE_KEYS })
  @IsIn(APP_MODULE_KEYS, { message: 'moduleKey must be a known component' })
  moduleKey: AppModuleKey;

  @ApiProperty({
    description:
      'The person’s own value. `true` or `false` sets an override; `null` clears it so the person follows the company setting.',
    nullable: true,
  })
  // `enabled` must be present: an explicit `null` clears the override, while
  // an omitted key is a malformed body (422) — never a silent clear.
  @ValidateIf((_dto, value) => value !== null)
  @IsBoolean({ message: 'enabled must be true, false or null' })
  enabled: boolean | null;
}

export class AppModuleMembersQueryDto {
  @ApiProperty({
    required: false,
    description: 'Name, employee code or phone.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}
