import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { User } from '../src/users/entities/user.entity';
import { MAX_VIDEO_SIZE_BYTES } from '../src/videos/constants/video.constants';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/enums/video-status.enum';

const execFileAsync = promisify(execFile);

interface LoginBody {
  access_token: string;
}

interface InitiateBody {
  videoId: string;
  slug: string;
  status: VideoStatus;
  uploadId: string;
  partSize: number;
  totalParts: number;
}

interface PartUrlBody {
  partNumber: number;
  url: string;
  expiresIn: number;
}

interface VideoDetailsBody {
  id: string;
  slug: string;
  title: string;
  status: VideoStatus;
  durationSeconds: number | null;
  metadata: {
    width: number | null;
    height: number | null;
    codec: string | null;
    audioCodec: string | null;
  } | null;
  streamUrl: string;
  downloadUrl: string;
  thumbnailUrl: string | null;
}

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

describe('Videos (e2e — Postgres + MinIO + Redis + Video Worker)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storageService: StorageService;
  let sampleVideoPath: string;
  let sampleVideoBuffer: Buffer;
  const createdStorageKeys: string[] = [];

  beforeAll(async () => {
    sampleVideoPath = join(tmpdir(), `streamtube-e2e-${Date.now()}.mp4`);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      sampleVideoPath,
    ]);
    sampleVideoBuffer = await readFile(sampleVideoPath);

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new ValidationExceptionFilter(),
      new DomainExceptionFilter(),
    );
    await app.init();

    dataSource = app.get(DataSource);
    storageService = app.get(StorageService);
  });

  afterAll(async () => {
    for (const key of createdStorageKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    await rm(sampleVideoPath, { force: true }).catch(() => undefined);
    await app.close();
  });

  beforeEach(async () => {
    await dataSource.query(
      'TRUNCATE TABLE "videos", "refresh_tokens", "verification_tokens", "channels", "users" CASCADE',
    );
    const throttlerStorage = app.get<{ storage?: Map<string, unknown> }>(
      ThrottlerStorage,
    );
    throttlerStorage.storage?.clear();
  });

  async function registerAndLogin(email: string): Promise<string> {
    const password = 'Password123!';
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    await dataSource
      .getRepository(User)
      .update({ email }, { is_confirmed: true });

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    return (loginRes.body as LoginBody).access_token;
  }

  async function waitForVideoReady(
    slug: string,
    timeoutMs = 20_000,
  ): Promise<VideoDetailsBody> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);
      const body = res.body as VideoDetailsBody;
      if (body.status === VideoStatus.READY) {
        return body;
      }
      if (body.status === VideoStatus.FAILED) {
        throw new Error(`Video ${slug} entered FAILED state during E2E test`);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`Timed out waiting for video ${slug} to become READY`);
  }

  it('should execute full upload → worker processing → thumbnail → Range streaming (206) → download pipeline', async () => {
    const ownerToken = await registerAndLogin('owner@example.com');
    const otherToken = await registerAndLogin('other@example.com');

    // 1. Initiate upload -> creates draft video with unique slug
    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'E2E StreamTube Clip',
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSize: sampleVideoBuffer.length,
      })
      .expect(201);

    const initBody = initRes.body as InitiateBody;
    expect(initBody.status).toBe(VideoStatus.DRAFT);
    expect(initBody.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(initBody.uploadId).toBeTruthy();

    // 2. Non-owner cannot request part URL (403)
    const forbiddenRes = await request(app.getHttpServer())
      .post(`/videos/${initBody.videoId}/uploads/part-url`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ partNumber: 1 })
      .expect(403);
    expect((forbiddenRes.body as ErrorBody).error).toBe('VIDEO_FORBIDDEN');

    // 3. Draft video cannot be streamed yet (409)
    const notReadyRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .expect(409);
    expect((notReadyRes.body as ErrorBody).error).toBe('VIDEO_NOT_READY');

    // 4. Request presigned part URL and upload directly to MinIO
    const partRes = await request(app.getHttpServer())
      .post(`/videos/${initBody.videoId}/uploads/part-url`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumber: 1 })
      .expect(200);

    const { url } = partRes.body as PartUrlBody;
    const uploadPut = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(sampleVideoBuffer),
    });
    expect(uploadPut.ok).toBe(true);
    const etag = uploadPut.headers.get('etag');
    expect(etag).toBeTruthy();

    // 5. Complete multipart upload -> status becomes processing & job enqueued
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${initBody.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        parts: [{ partNumber: 1, etag: etag! }],
      })
      .expect(200);
    expect((completeRes.body as { status: VideoStatus }).status).toBe(
      VideoStatus.PROCESSING,
    );

    // 6. Wait for real video-worker container to process video via FFmpeg/ffprobe
    const readyVideo = await waitForVideoReady(initBody.slug);
    expect(readyVideo.status).toBe(VideoStatus.READY);
    expect(readyVideo.durationSeconds).toBeGreaterThanOrEqual(1.8);
    expect(readyVideo.metadata?.width).toBe(320);
    expect(readyVideo.metadata?.height).toBe(240);
    expect(readyVideo.metadata?.codec).toBe('h264');
    expect(readyVideo.thumbnailUrl).toBe(`/videos/${initBody.slug}/thumbnail`);

    const dbVideo = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: initBody.videoId });
    createdStorageKeys.push(dbVideo.storage_key);
    if (dbVideo.thumbnail_key) {
      createdStorageKeys.push(dbVideo.thumbnail_key);
    }

    // 7. Thumbnail endpoint returns real JPEG
    const thumbRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/thumbnail`)
      .buffer(true)
      .expect(200);
    expect(thumbRes.headers['content-type']).toContain('image/jpeg');
    const thumbBuf = thumbRes.body as Buffer;
    expect(thumbBuf[0]).toBe(0xff);
    expect(thumbBuf[1]).toBe(0xd8);
    expect(thumbBuf[2]).toBe(0xff);

    // 8. Streaming with HTTP Range returns 206 Partial Content with exact bytes
    const rangeRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .set('Range', 'bytes=0-1023')
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(206);

    expect(rangeRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeRes.headers['content-range']).toBe(
      `bytes 0-1023/${sampleVideoBuffer.length}`,
    );
    expect(rangeRes.headers['content-length']).toBe('1024');
    expect(
      (rangeRes.body as Buffer).equals(sampleVideoBuffer.subarray(0, 1024)),
    ).toBe(true);

    // 9. Invalid byte range returns 416
    await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/stream`)
      .set('Range', `bytes=${sampleVideoBuffer.length + 100}-`)
      .expect(416);

    // 10. Download endpoint returns full file with attachment disposition
    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${initBody.slug}/download`)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(downloadRes.headers['content-disposition']).toContain('attachment');
    expect((downloadRes.body as Buffer).equals(sampleVideoBuffer)).toBe(true);
  }, 30_000);

  it('should enforce auth, size limit (10GB), format validation, and abort flow', async () => {
    // Unauthenticated initiate -> 401
    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .send({
        filename: 'test.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      })
      .expect(401);

    const token = await registerAndLogin('limits@example.com');

    // > 10GB rejected with 400
    await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'too-big.mp4',
        mimeType: 'video/mp4',
        fileSize: MAX_VIDEO_SIZE_BYTES + 1,
      })
      .expect(400);

    // Unsupported MIME type rejected with 400
    const badMimeRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        fileSize: 1024,
      })
      .expect(400);
    expect((badMimeRes.body as ErrorBody).error).toBe(
      'UNSUPPORTED_VIDEO_FORMAT',
    );

    // Initiate + Abort deletes draft
    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/initiate')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'cancel-me.mp4',
        mimeType: 'video/mp4',
        fileSize: 2048,
      })
      .expect(201);
    const { videoId, slug } = initRes.body as InitiateBody;

    await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/abort`)
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    await request(app.getHttpServer()).get(`/videos/${slug}`).expect(404);
  });
});
