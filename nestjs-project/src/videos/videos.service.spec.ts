import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ChannelsService } from '../channels/channels.service';
import {
  InvalidRangeException,
  InvalidVideoStatusException,
  UnsupportedVideoFormatException,
  VideoFileTooLargeException,
  VideoNotReadyException,
  VideoOwnershipException,
} from '../common/exceptions/video.exceptions';
import { StorageService } from '../storage/storage.service';
import {
  MAX_VIDEO_SIZE_BYTES,
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from './constants/video.constants';
import { Video } from './entities/video.entity';
import { VideoStatus } from './enums/video-status.enum';
import { parseByteRange, VideosService } from './videos.service';

describe('VideosService (unit)', () => {
  let service: VideosService;
  const mockVideoRepo = {
    create: jest.fn((data: Partial<Video>) => data as Video),
    save: jest.fn((entity: Video) => Promise.resolve(entity)),
    findOne: jest.fn(),
    remove: jest.fn(),
  };
  const mockChannelsService = {
    findByUserId: jest.fn(),
  };
  const mockStorageService = {
    buildVideoKey: jest.fn(
      (channelId: string, videoId: string, ext: string) =>
        `videos/${channelId}/${videoId}/original.${ext}`,
    ),
    createMultipartUpload: jest.fn(),
    getPresignedPartUrl: jest.fn(),
    completeMultipartUpload: jest.fn(),
    abortMultipartUpload: jest.fn(),
  };
  const mockQueue = {
    add: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: mockVideoRepo },
        { provide: ChannelsService, useValue: mockChannelsService },
        { provide: StorageService, useValue: mockStorageService },
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: mockQueue,
        },
      ],
    }).compile();

    service = moduleRef.get(VideosService);
  });

  it('should reject files exceeding 10GB on initiateUpload', async () => {
    await expect(
      service.initiateUpload('user-1', {
        filename: 'huge.mp4',
        mimeType: 'video/mp4',
        fileSize: MAX_VIDEO_SIZE_BYTES + 1,
      }),
    ).rejects.toThrow(VideoFileTooLargeException);
  });

  it('should reject unsupported MIME types on initiateUpload', async () => {
    await expect(
      service.initiateUpload('user-1', {
        filename: 'malware.exe',
        mimeType: 'application/x-msdownload',
        fileSize: 1024,
      }),
    ).rejects.toThrow(UnsupportedVideoFormatException);
  });

  it('should create draft video with unique slug and return multipart info', async () => {
    mockChannelsService.findByUserId.mockResolvedValue({ id: 'chan-1' });
    mockStorageService.createMultipartUpload.mockResolvedValue('upload-xyz');

    const result = await service.initiateUpload('user-1', {
      filename: 'vacation.mp4',
      mimeType: 'video/mp4',
      fileSize: 25 * 1024 * 1024,
    });

    expect(result.status).toBe(VideoStatus.DRAFT);
    expect(result.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(result.uploadId).toBe('upload-xyz');
    expect(result.totalParts).toBe(3);
    expect(mockVideoRepo.save).toHaveBeenCalledTimes(1);
  });

  it('should forbid another user from requesting part URLs', async () => {
    mockVideoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      channel_id: 'chan-owner',
      status: VideoStatus.DRAFT,
      upload_id: 'upload-1',
    });
    mockChannelsService.findByUserId.mockResolvedValue({ id: 'chan-other' });

    await expect(
      service.getUploadPartUrl('other-user', 'vid-1', { partNumber: 1 }),
    ).rejects.toThrow(VideoOwnershipException);
  });

  it('should reject completeUpload when video is not draft', async () => {
    mockVideoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      channel_id: 'chan-1',
      status: VideoStatus.PROCESSING,
      upload_id: null,
    });
    mockChannelsService.findByUserId.mockResolvedValue({ id: 'chan-1' });

    await expect(
      service.completeUpload('user-1', 'vid-1', {
        parts: [{ partNumber: 1, etag: '"e1"' }],
      }),
    ).rejects.toThrow(InvalidVideoStatusException);
  });

  it('should complete multipart upload, set status processing, and enqueue job', async () => {
    mockVideoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      channel_id: 'chan-1',
      slug: 'AbCdEf12345',
      title: 'Demo',
      status: VideoStatus.DRAFT,
      storage_key: 'videos/chan-1/vid-1/original.mp4',
      upload_id: 'upload-1',
    });
    mockChannelsService.findByUserId.mockResolvedValue({ id: 'chan-1' });
    mockStorageService.completeMultipartUpload.mockResolvedValue(undefined);
    mockQueue.add.mockResolvedValue({ id: 'job-1' });

    const result = await service.completeUpload('user-1', 'vid-1', {
      parts: [{ partNumber: 1, etag: '"e1"' }],
    });

    expect(result.status).toBe(VideoStatus.PROCESSING);
    expect(mockQueue.add).toHaveBeenCalledWith(
      VIDEO_PROCESS_JOB,
      {
        videoId: 'vid-1',
        channelId: 'chan-1',
        storageKey: 'videos/chan-1/vid-1/original.mp4',
      },
      expect.objectContaining({ attempts: 3 }),
    );
  });

  it('should reject streaming when video is not ready', async () => {
    mockVideoRepo.findOne.mockResolvedValue({
      id: 'vid-1',
      slug: 'AbCdEf12345',
      status: VideoStatus.PROCESSING,
    });

    await expect(
      service.getVideoStream('AbCdEf12345', 'bytes=0-100'),
    ).rejects.toThrow(VideoNotReadyException);
  });
});

describe('parseByteRange (unit)', () => {
  it('should parse explicit start and end ranges', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
  });

  it('should clamp end beyond totalSize to totalSize - 1', () => {
    expect(parseByteRange('bytes=500-5000', 1000)).toEqual({
      start: 500,
      end: 999,
    });
  });

  it('should handle suffix ranges', () => {
    expect(parseByteRange('bytes=-200', 1000)).toEqual({
      start: 800,
      end: 999,
    });
  });

  it('should throw InvalidRangeException on out-of-bounds or malformed headers', () => {
    expect(() => parseByteRange('bytes=1000-1200', 1000)).toThrow(
      InvalidRangeException,
    );
    expect(() => parseByteRange('bytes=500-100', 1000)).toThrow(
      InvalidRangeException,
    );
    expect(() => parseByteRange('invalid', 1000)).toThrow(
      InvalidRangeException,
    );
  });
});
