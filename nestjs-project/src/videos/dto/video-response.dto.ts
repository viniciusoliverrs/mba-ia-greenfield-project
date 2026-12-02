import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { VideoMetadata } from '../entities/video.entity';
import { Video } from '../entities/video.entity';
import { VideoStatus } from '../enums/video-status.enum';

export class InitiateUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({ example: 'aB3dE5fG7hJ' })
  slug: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.DRAFT })
  status: VideoStatus;

  @ApiProperty()
  uploadId: string;

  @ApiProperty({ example: 10485760 })
  partSize: number;

  @ApiProperty({ example: 10 })
  totalParts: number;
}

export class PartUrlResponseDto {
  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty()
  url: string;

  @ApiProperty({ example: 900 })
  expiresIn: number;
}

export class CompleteUploadResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'aB3dE5fG7hJ' })
  slug: string;

  @ApiProperty({ example: 'My First Video' })
  title: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSING })
  status: VideoStatus;
}

export class VideoResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  channelId: string;

  @ApiProperty({ example: 'aB3dE5fG7hJ' })
  slug: string;

  @ApiProperty({ example: 'My First Video' })
  title: string;

  @ApiProperty({ enum: VideoStatus })
  status: VideoStatus;

  @ApiProperty({ example: 'video/mp4' })
  mimeType: string;

  @ApiProperty({ example: 104857600 })
  fileSize: number;

  @ApiPropertyOptional({ nullable: true, example: 12.5 })
  durationSeconds: number | null;

  @ApiPropertyOptional({ nullable: true, type: Object })
  metadata: VideoMetadata | null;

  @ApiProperty({ example: '/videos/aB3dE5fG7hJ/stream' })
  streamUrl: string;

  @ApiProperty({ example: '/videos/aB3dE5fG7hJ/download' })
  downloadUrl: string;

  @ApiPropertyOptional({
    nullable: true,
    example: '/videos/aB3dE5fG7hJ/thumbnail',
  })
  thumbnailUrl: string | null;

  @ApiPropertyOptional({ nullable: true })
  processingError: string | null;

  @ApiPropertyOptional({ nullable: true })
  processedAt: Date | null;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  static fromEntity(video: Video): VideoResponseDto {
    const dto = new VideoResponseDto();
    dto.id = video.id;
    dto.channelId = video.channel_id;
    dto.slug = video.slug;
    dto.title = video.title;
    dto.status = video.status;
    dto.mimeType = video.mime_type;
    dto.fileSize = video.file_size;
    dto.durationSeconds = video.duration_seconds;
    dto.metadata = video.metadata;
    dto.streamUrl = `/videos/${video.slug}/stream`;
    dto.downloadUrl = `/videos/${video.slug}/download`;
    dto.thumbnailUrl = video.thumbnail_key
      ? `/videos/${video.slug}/thumbnail`
      : null;
    dto.processingError = video.processing_error;
    dto.processedAt = video.processed_at;
    dto.createdAt = video.created_at;
    dto.updatedAt = video.updated_at;
    return dto;
  }
}
