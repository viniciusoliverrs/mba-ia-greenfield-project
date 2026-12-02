import { ConfigModule, ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { User } from '../users/entities/user.entity';
import type { VideoProcessJobPayload } from '../videos/constants/video.constants';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/enums/video-status.enum';
import { MediaProcessorService } from './media-processor.service';
import { VideoProcessingProcessor } from './video-processing.processor';

const execFileAsync = promisify(execFile);

describe('VideoProcessingProcessor (integration — Postgres + MinIO + FFmpeg)', () => {
  let moduleRef: TestingModule;
  let processor: VideoProcessingProcessor;
  let storageService: StorageService;
  let dataSource: DataSource;
  const createdKeys: string[] = [];
  const sampleMp4Path = join(tmpdir(), `streamtube-proc-${Date.now()}.mp4`);

  beforeAll(async () => {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      sampleMp4Path,
    ]);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, storageConfig],
        }),
        TypeOrmModule.forRootAsync({
          inject: [databaseConfig.KEY],
          useFactory: (dbCfg: ConfigType<typeof databaseConfig>) => ({
            type: 'postgres',
            host: dbCfg.host,
            port: dbCfg.port,
            username: dbCfg.username,
            password: dbCfg.password,
            database: dbCfg.name,
            entities: [User, Channel, Video],
            synchronize: false,
          }),
        }),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [MediaProcessorService, VideoProcessingProcessor],
    }).compile();

    await moduleRef.init();
    processor = moduleRef.get(VideoProcessingProcessor);
    storageService = moduleRef.get(StorageService);
    dataSource = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await rm(sampleMp4Path, { force: true }).catch(() => undefined);
    await moduleRef.close();
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "videos", "channels", "users" CASCADE',
    );
  });

  async function seedProcessingVideo(
    storageKey: string,
    slug: string,
  ): Promise<Video> {
    const userRepo = dataSource.getRepository(User);
    const channelRepo = dataSource.getRepository(Channel);
    const videoRepo = dataSource.getRepository(Video);

    const user = await userRepo.save(
      userRepo.create({
        email: `${slug}@example.com`,
        password: 'hash',
        is_confirmed: true,
      }),
    );
    const channel = await channelRepo.save(
      channelRepo.create({
        name: 'WorkerTest',
        nickname: `worker_${slug.toLowerCase()}`,
        user_id: user.id,
      }),
    );
    return videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug,
        title: 'Worker Sample',
        original_filename: 'sample.mp4',
        mime_type: 'video/mp4',
        file_size: 12345,
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
      }),
    );
  }

  it('should process an uploaded MP4, store thumbnail in MinIO, and mark video ready', async () => {
    const videoBytes = await readFile(sampleMp4Path);
    const storageKey = `videos/test/${randomUUID()}/original.mp4`;
    createdKeys.push(storageKey);

    await storageService.putObject(storageKey, videoBytes, 'video/mp4');
    const video = await seedProcessingVideo(storageKey, 'WorkerOk001');

    const fakeJob = {
      id: 'job-ok-1',
      attemptsMade: 0,
      opts: { attempts: 3 },
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey,
      },
    } as Job<VideoProcessJobPayload>;

    await processor.process(fakeJob);

    const updated = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.READY);
    expect(updated.duration_seconds).toBeGreaterThanOrEqual(1.8);
    expect(updated.metadata?.width).toBe(320);
    expect(updated.metadata?.height).toBe(240);
    expect(updated.thumbnail_key).toBeTruthy();
    expect(updated.processed_at).toBeInstanceOf(Date);

    createdKeys.push(updated.thumbnail_key!);
    const thumbHead = await storageService.headObject(updated.thumbnail_key!);
    expect(thumbHead.contentLength).toBeGreaterThan(100);
    expect(thumbHead.contentType).toBe('image/jpeg');
  });

  it('should mark video failed with processing_error on final attempt for corrupt file', async () => {
    const storageKey = `videos/test/${randomUUID()}/corrupt.mp4`;
    createdKeys.push(storageKey);

    await storageService.putObject(
      storageKey,
      Buffer.from('not-a-valid-video'),
      'video/mp4',
    );
    const video = await seedProcessingVideo(storageKey, 'WorkerFail1');

    const fakeJob = {
      id: 'job-fail-1',
      attemptsMade: 3,
      opts: { attempts: 3 },
      data: {
        videoId: video.id,
        channelId: video.channel_id,
        storageKey,
      },
    } as Job<VideoProcessJobPayload>;

    await expect(processor.process(fakeJob)).rejects.toThrow();
    await processor.onFailed(
      fakeJob,
      new Error('ffprobe failed on corrupt file'),
    );

    const updated = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });
    expect(updated.status).toBe(VideoStatus.FAILED);
    expect(updated.processing_error).toContain('ffprobe failed');
  });
});
