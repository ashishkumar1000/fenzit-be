import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';
import { trim } from '../../common/utils/trim.transformer';

export class ReplyDto {
  @ApiProperty({
    description:
      '1 to 350 characters; line breaks allowed, no other control characters',
  })
  @Transform(trim)
  @IsString()
  @Length(1, 350)
  @Matches(/^(?:[^\p{Cc}]|\n)+$/u, { message: 'replyText must be plain text' })
  replyText: string;
}
