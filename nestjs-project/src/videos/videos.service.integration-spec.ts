import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { User } from '../users/entities/user.entity';
import {
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
  type VideoProcessJobPayload,
} from './constants/video.constants';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

describe('VideosService (integration — Postgres + MinIO + Redis)', () => {
  let moduleRef: TestingModule;
  let videosService: VideosService;
  let storageService: StorageService;
  let dataSource: DataSource;
  let queue: Queue<VideoProcessJobPayload>;
  const uploadedKeys: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, storageConfig, queueConfig],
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
        BullModule.forRootAsync({
          inject: [queueConfig.KEY],
          useFactory: (qCfg: ConfigType<typeof queueConfig>) => ({
            connection: { host: qCfg.host, port: qCfg.port },
          }),
        }),
        ChannelsModule,
        StorageModule,
        VideosModule,
      ],
    }).compile();

    await moduleRef.init();
    videosService = moduleRef.get(VideosService);
    storageService = moduleRef.get(StorageService);
    dataSource = moduleRef.get(DataSource);
    queue = moduleRef.get<Queue<VideoProcessJobPayload>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
  });

  afterAll(async () => {
    for (const key of uploadedKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await queue.drain(true);
    await moduleRef.close();
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "videos", "channels", "users" CASCADE',
    );
    await queue.drain(true);
  });

  async function seedUserAndChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const userRepo = dataSource.getRepository(User);
    const channelRepo = dataSource.getRepository(Channel);
    const user = await userRepo.save(
      userRepo.create({
        email: 'uploader@example.com',
        password: 'hash',
        is_confirmed: true,
      }),
    );
    const channel = await channelRepo.save(
      channelRepo.create({
        name: 'Uploader',
        nickname: 'uploader',
        user_id: user.id,
      }),
    );
    return { user, channel };
  }

  it('should initiate draft upload, upload part to MinIO, complete upload, and enqueue BullMQ job', async () => {
    const { user, channel } = await seedUserAndChannel();
    const payload = Buffer.from('fake-mp4-bytes-for-multipart-test');

    const init = await videosService.initiateUpload(user.id, {
      title: 'Integration Clip',
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      fileSize: payload.length,
    });

    expect(init.status).toBe(VideoStatus.DRAFT);
    expect(init.slug).toHaveLength(11);

    const videoInDb = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: init.videoId });
    uploadedKeys.push(videoInDb.storage_key);
    expect(videoInDb.channel_id).toBe(channel.id);

    const partUrl = await videosService.getUploadPartUrl(
      user.id,
      init.videoId,
      { partNumber: 1 },
    );

    const putRes = await fetch(partUrl.url, { method: 'PUT', body: payload });
    expect(putRes.ok).toBe(true);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const completed = await videosService.completeUpload(
      user.id,
      init.videoId,
      {
        parts: [{ partNumber: 1, etag: etag! }],
      },
    );
    expect(completed.status).toBe(VideoStatus.PROCESSING);

    const allJobs = await queue.getJobs([
      'waiting',
      'active',
      'delayed',
      'completed',
      'failed',
    ]);
    const job = allJobs.find((j) => j.data.videoId === init.videoId);
    expect(job).toBeDefined();
    expect(job!.name).toBe(VIDEO_PROCESS_JOB);
    expect(job!.data.storageKey).toBe(videoInDb.storage_key);
  });
});
