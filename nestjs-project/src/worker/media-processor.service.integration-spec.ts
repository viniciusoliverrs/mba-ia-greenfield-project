import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MediaProcessorService } from './media-processor.service';

const execFileAsync = promisify(execFile);

describe('MediaProcessorService (integration — real FFmpeg/ffprobe)', () => {
  const service = new MediaProcessorService();
  const tempVideo = join(tmpdir(), `streamtube-test-${Date.now()}.mp4`);
  const tempThumb = join(tmpdir(), `streamtube-test-${Date.now()}.jpg`);

  beforeAll(async () => {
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
      tempVideo,
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      rm(tempVideo, { force: true }).catch(() => undefined),
      rm(tempThumb, { force: true }).catch(() => undefined),
    ]);
  });

  it('should extract duration and technical metadata via ffprobe', async () => {
    const result = await service.probe(tempVideo);

    expect(result.durationSeconds).toBeGreaterThanOrEqual(1.8);
    expect(result.durationSeconds).toBeLessThanOrEqual(2.5);
    expect(result.metadata.width).toBe(320);
    expect(result.metadata.height).toBe(240);
    expect(result.metadata.codec).toBe('h264');
    expect(result.metadata.audioCodec).toBe('aac');
    expect(result.metadata.fileSize).toBeGreaterThan(0);
  });

  it('should generate a valid JPEG thumbnail via ffmpeg', async () => {
    await service.generateThumbnail(tempVideo, tempThumb, 1);

    const bytes = await readFile(tempThumb);
    expect(bytes.length).toBeGreaterThan(100);
    // JPEG magic bytes FF D8 FF
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[2]).toBe(0xff);
  });
});
