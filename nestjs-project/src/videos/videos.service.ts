import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { extname, parse as parsePath } from 'node:path';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  InvalidVideoStatusException,
  UnsupportedVideoFormatException,
  UploadCompletionFailedException,
  VideoFileTooLargeException,
  VideoNotFoundException,
  VideoOwnershipException,
} from '../common/exceptions/video.exceptions';
import { StorageService } from '../storage/storage.service';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  DEFAULT_PART_SIZE_BYTES,
  MAX_VIDEO_SIZE_BYTES,
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
  type VideoProcessJobPayload,
} from './constants/video.constants';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { GetPartUrlDto } from './dto/get-part-url.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PartUrlResponseDto,
} from './dto/video-response.dto';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { generateVideoSlug } from './utils/slug.util';

const PG_UNIQUE_VIOLATION = '23505';
const MAX_SLUG_RETRIES = 5;

function isSlugUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = err.driverError as
    | { code?: string; detail?: string }
    | undefined;
  return (
    driverError?.code === PG_UNIQUE_VIOLATION &&
    typeof driverError.detail === 'string' &&
    driverError.detail.includes('slug')
  );
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoQueue: Queue<VideoProcessJobPayload>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    if (dto.fileSize > MAX_VIDEO_SIZE_BYTES) {
      throw new VideoFileTooLargeException(MAX_VIDEO_SIZE_BYTES);
    }

    if (!ALLOWED_VIDEO_MIME_TYPES.has(dto.mimeType)) {
      throw new UnsupportedVideoFormatException(dto.mimeType);
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new VideoOwnershipException();
    }

    const videoId = randomUUID();
    const ext = extname(dto.filename).replace(/^\./, '').toLowerCase() || 'mp4';
    const storageKey = this.storageService.buildVideoKey(
      channel.id,
      videoId,
      ext,
    );
    const title =
      dto.title?.trim() || parsePath(dto.filename).name || 'Untitled Video';

    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      dto.mimeType,
    );

    try {
      const saved = await this.saveVideoWithUniqueSlug({
        id: videoId,
        channel_id: channel.id,
        title: title.slice(0, 200),
        original_filename: dto.filename,
        mime_type: dto.mimeType,
        file_size: dto.fileSize,
        status: VideoStatus.DRAFT,
        storage_key: storageKey,
        upload_id: uploadId,
      });

      const partSize = DEFAULT_PART_SIZE_BYTES;
      const totalParts = Math.max(1, Math.ceil(dto.fileSize / partSize));

      return {
        videoId: saved.id,
        slug: saved.slug,
        status: saved.status,
        uploadId,
        partSize,
        totalParts,
      };
    } catch (error) {
      await this.storageService
        .abortMultipartUpload(storageKey, uploadId)
        .catch(() => undefined);
      throw error;
    }
  }

  async getUploadPartUrl(
    userId: string,
    videoId: string,
    dto: GetPartUrlDto,
  ): Promise<PartUrlResponseDto> {
    const video = await this.findOwnedDraftVideo(userId, videoId);
    if (!video.upload_id) {
      throw new InvalidVideoStatusException(
        'Video does not have an active multipart upload session',
      );
    }

    const { url, expiresIn } = await this.storageService.getPresignedPartUrl(
      video.storage_key,
      video.upload_id,
      dto.partNumber,
    );

    return {
      partNumber: dto.partNumber,
      url,
      expiresIn,
    };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.findOwnedDraftVideo(userId, videoId);
    if (!video.upload_id) {
      throw new InvalidVideoStatusException(
        'Video does not have an active multipart upload session',
      );
    }

    try {
      await this.storageService.completeMultipartUpload(
        video.storage_key,
        video.upload_id,
        dto.parts,
      );
    } catch (error: unknown) {
      const reason =
        error instanceof Error ? error.message : 'S3 completion rejected';
      throw new UploadCompletionFailedException(reason);
    }

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    video.processing_error = null;
    const saved = await this.videoRepository.save(video);

    await this.videoQueue.add(
      VIDEO_PROCESS_JOB,
      {
        videoId: saved.id,
        channelId: saved.channel_id,
        storageKey: saved.storage_key,
      },
      {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    );

    return {
      id: saved.id,
      slug: saved.slug,
      title: saved.title,
      status: saved.status,
    };
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.findOwnedDraftVideo(userId, videoId);

    if (video.upload_id) {
      await this.storageService
        .abortMultipartUpload(video.storage_key, video.upload_id)
        .catch(() => undefined);
    }

    await this.videoRepository.remove(video);
  }

  private async findOwnedDraftVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new VideoOwnershipException();
    }

    if (video.status !== VideoStatus.DRAFT) {
      throw new InvalidVideoStatusException(
        `Video is in "${video.status}" status and cannot modify upload`,
      );
    }

    return video;
  }

  private async saveVideoWithUniqueSlug(
    data: Partial<Video>,
  ): Promise<Video> {
    for (let attempt = 0; attempt < MAX_SLUG_RETRIES; attempt++) {
      const slug = generateVideoSlug();
      const entity = this.videoRepository.create({ ...data, slug });
      try {
        return await this.videoRepository.save(entity);
      } catch (err) {
        if (isSlugUniqueViolation(err)) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Video slug conflict could not be resolved after retries');
  }
}
