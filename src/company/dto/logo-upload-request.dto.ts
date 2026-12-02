import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, Max, Min } from 'class-validator';
import {
  IMAGE_MAX_BYTES,
  IMAGE_MIME_TO_EXT,
  type ImageMimeType,
} from '../../common/uploads/image-upload';

/** Step 1 of setting the organisation logo: ask for a presigned upload link. */
export class LogoUploadRequestDto {
  @ApiProperty({ enum: Object.keys(IMAGE_MIME_TO_EXT), example: 'image/png' })
  @IsIn(Object.keys(IMAGE_MIME_TO_EXT))
  mimeType: ImageMimeType;

  @ApiProperty({
    example: 512000,
    description: 'Size of the logo in bytes. Must be 2 MB or less.',
  })
  @IsInt()
  @Min(1)
  @Max(IMAGE_MAX_BYTES)
  sizeBytes: number;
}
