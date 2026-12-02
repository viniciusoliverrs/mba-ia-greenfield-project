import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('StorageService (integration — real MinIO)', () => {
  let storageService: StorageService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();

    await moduleRef.init();
    storageService = moduleRef.get(StorageService);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storageService.deleteObject(key).catch(() => undefined);
    }
    storageService.onModuleDestroy();
  });

  it('should complete a real multipart upload via presigned URL and stream byte ranges', async () => {
    const key = `videos/test-channel/${randomUUID()}/original.bin`;
    createdKeys.push(key);

    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

    const uploadId = await storageService.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    expect(uploadId).toBeTruthy();

    const { url, expiresIn } = await storageService.getPresignedPartUrl(
      key,
      uploadId,
      1,
    );
    expect(url).toContain('uploadId=');
    expect(expiresIn).toBeGreaterThanOrEqual(60);

    const uploadResponse = await fetch(url, {
      method: 'PUT',
      body: payload,
    });
    expect(uploadResponse.ok).toBe(true);
    const etag = uploadResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await storageService.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag! },
    ]);

    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(payload.length);

    const rangeObj = await storageService.getObjectStream(key, 'bytes=0-9');
    const slice = await streamToBuffer(rangeObj.stream);
    expect(slice.toString()).toBe('0123456789');
    expect(rangeObj.contentLength).toBe(10);
  });

  it('should put, read, and delete a thumbnail object', async () => {
    const key = `thumbnails/test-channel/${randomUUID()}/thumbnail.jpg`;
    createdKeys.push(key);

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await storageService.putObject(key, fakeJpeg, 'image/jpeg');

    const head = await storageService.headObject(key);
    expect(head.contentLength).toBe(fakeJpeg.length);
    expect(head.contentType).toBe('image/jpeg');

    const { stream } = await storageService.getObjectStream(key);
    const downloaded = await streamToBuffer(stream);
    expect(downloaded.equals(fakeJpeg)).toBe(true);
  });
});
