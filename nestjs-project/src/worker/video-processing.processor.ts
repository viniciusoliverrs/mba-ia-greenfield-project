import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import {
  VIDEO_PROCESSING_QUEUE,
  type VideoProcessJobPayload,
} from '../videos/constants/video.constants';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/enums/video-status.enum';
import { MediaProcessorService } from './media-processor.service';

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly mediaProcessor: MediaProcessorService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessJobPayload>): Promise<void> {
    const { videoId, channelId, storageKey } = job.data;
    this.logger.log(
      `Processing video ${videoId} (job ${job.id}, attempt ${job.attemptsMade + 1})`,
    );

    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });

    if (!video) {
      this.logger.warn(`Video ${videoId} not found — skipping job`);
      return;
    }

    if (video.status === VideoStatus.READY) {
      this.logger.log(`Video ${videoId} already ready — skipping job`);
      return;
    }

    const suffix = randomBytes(6).toString('hex');
    const tempVideoPath = join(tmpdir(), `streamtube-${videoId}-${suffix}.tmp`);
    const tempThumbPath = join(tmpdir(), `streamtube-${videoId}-${suffix}.jpg`);

    try {
      await this.storageService.downloadObjectToFile(storageKey, tempVideoPath);

      const { durationSeconds, metadata } =
        await this.mediaProcessor.probe(tempVideoPath);

      const seekSeconds = Math.min(Math.floor(durationSeconds * 0.1), 5);
      await this.mediaProcessor.generateThumbnail(
        tempVideoPath,
        tempThumbPath,
        seekSeconds,
      );

      const thumbnailBuffer = await readFile(tempThumbPath);
      const thumbnailKey = this.storageService.buildThumbnailKey(
        channelId,
        videoId,
      );
      await this.storageService.putObject(
        thumbnailKey,
        thumbnailBuffer,
        'image/jpeg',
      );

      video.status = VideoStatus.READY;
      video.duration_seconds = durationSeconds;
      video.metadata = metadata;
      video.thumbnail_key = thumbnailKey;
      video.processing_error = null;
      video.processed_at = new Date();
      await this.videoRepository.save(video);

      this.logger.log(
        `Video ${videoId} processed successfully (${durationSeconds.toFixed(2)}s)`,
      );
    } finally {
      await Promise.all([
        rm(tempVideoPath, { force: true }).catch(() => undefined),
        rm(tempThumbPath, { force: true }).catch(() => undefined),
      ]);
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<VideoProcessJobPayload> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;

    const maxAttempts = job.opts.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade >= maxAttempts;

    this.logger.error(
      `Job ${job.id} for video ${job.data.videoId} failed (attempt ${job.attemptsMade}/${maxAttempts}): ${error.message}`,
    );

    if (isFinalAttempt) {
      await this.markVideoFailed(job.data.videoId, error.message);
    }
  }

  async markVideoFailed(videoId: string, errorMessage: string): Promise<void> {
    const sanitized = errorMessage.slice(0, 1000);
    await this.videoRepository.update(
      { id: videoId },
      {
        status: VideoStatus.FAILED,
        processing_error: sanitized,
      },
    );
  }
}
