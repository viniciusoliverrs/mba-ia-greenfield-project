import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';
import { MAX_MULTIPART_PARTS } from '../constants/video.constants';

export class GetPartUrlDto {
  @ApiProperty({
    example: 1,
    minimum: 1,
    maximum: MAX_MULTIPART_PARTS,
    description: '1-based multipart upload part number',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_MULTIPART_PARTS)
  partNumber: number;
}
