import { StorageService } from './storage.service';

describe('StorageService (unit)', () => {
  let service: StorageService;

  beforeEach(() => {
    service = new StorageService({
      endpoint: 'http://minio:9000',
      publicEndpoint: 'http://minio:9000',
      region: 'us-east-1',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      bucket: 'streamtube-media',
      forcePathStyle: true,
      presignedUrlExpiresIn: 900,
    });
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  it('should build normalized video storage keys', () => {
    expect(service.buildVideoKey('chan-1', 'vid-1', '.MP4')).toBe(
      'videos/chan-1/vid-1/original.mp4',
    );
    expect(service.buildVideoKey('chan-1', 'vid-1', 'webm')).toBe(
      'videos/chan-1/vid-1/original.webm',
    );
    expect(service.buildVideoKey('chan-1', 'vid-1', '')).toBe(
      'videos/chan-1/vid-1/original.mp4',
    );
  });

  it('should build thumbnail storage keys', () => {
    expect(service.buildThumbnailKey('chan-1', 'vid-1')).toBe(
      'thumbnails/chan-1/vid-1/thumbnail.jpg',
    );
  });
});
