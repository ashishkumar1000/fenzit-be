import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

/** Step 2 of setting the organisation logo: confirm the upload finished. */
export class ConfirmLogoDto {
  @ApiProperty({
    example:
      'logos/3f1e2d3c-4b5a-4968-8778-6f5e4d3c2b1a/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.png',
    description:
      'The key returned by POST /company/logo/upload-url, after the upload finished.',
  })
  @IsString()
  @Matches(/^logos\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png)$/)
  key: string;
}
