import { DataSource, Repository } from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { Channel } from '../../channels/entities/channel.entity';
import { Video } from './video.entity';
import { VideoStatus } from '../enums/video-status.enum';
import { createTestDataSource } from '../../test/create-test-data-source';

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource([User, Channel, Video]);
    await dataSource.initialize();
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "videos", "channels", "users" CASCADE',
    );
  });

  async function createOwnerChannel(): Promise<Channel> {
    const user = await userRepo.save(
      userRepo.create({
        email: 'creator@example.com',
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    return channelRepo.save(
      channelRepo.create({
        name: 'Creator',
        nickname: 'creator',
        user_id: user.id,
      }),
    );
  }

  it('should persist a draft video linked to a channel with default status and metadata', async () => {
    const channel = await createOwnerChannel();

    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'AbCdEf12345',
        title: 'Demo Video',
        original_filename: 'demo.mp4',
        mime_type: 'video/mp4',
        file_size: 10_737_418_240,
        storage_key: `videos/${channel.id}/test/original.mp4`,
        upload_id: 'upload-123',
      }),
    );

    const found = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.slug).toBe('AbCdEf12345');
    expect(found.file_size).toBe(10_737_418_240);
    expect(found.thumbnail_key).toBeNull();
    expect(found.duration_seconds).toBeNull();
    expect(found.metadata).toBeNull();
  });

  it('should reject duplicate slugs with unique constraint violation', async () => {
    const channel = await createOwnerChannel();

    await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'UniqueSlug1',
        title: 'First',
        original_filename: 'first.mp4',
        mime_type: 'video/mp4',
        file_size: 1024,
        storage_key: `videos/${channel.id}/1/original.mp4`,
      }),
    );

    await expect(
      videoRepo.save(
        videoRepo.create({
          channel_id: channel.id,
          slug: 'UniqueSlug1',
          title: 'Second',
          original_filename: 'second.mp4',
          mime_type: 'video/mp4',
          file_size: 2048,
          storage_key: `videos/${channel.id}/2/original.mp4`,
        }),
      ),
    ).rejects.toThrow();
  });

  it('should persist jsonb metadata and ready status', async () => {
    const channel = await createOwnerChannel();

    const saved = await videoRepo.save(
      videoRepo.create({
        channel_id: channel.id,
        slug: 'ReadySlug01',
        title: 'Processed',
        original_filename: 'processed.mp4',
        mime_type: 'video/mp4',
        file_size: 50000,
        status: VideoStatus.READY,
        storage_key: `videos/${channel.id}/3/original.mp4`,
        thumbnail_key: `thumbnails/${channel.id}/3/thumbnail.jpg`,
        duration_seconds: 12.5,
        metadata: {
          width: 1280,
          height: 720,
          codec: 'h264',
          audioCodec: 'aac',
          bitrate: 800000,
          formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
          fileSize: 50000,
        },
        processed_at: new Date(),
      }),
    );

    const found = await videoRepo.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.READY);
    expect(found.duration_seconds).toBe(12.5);
    expect(found.metadata?.width).toBe(1280);
    expect(found.metadata?.codec).toBe('h264');
  });
});
