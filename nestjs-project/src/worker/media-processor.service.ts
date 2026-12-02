import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { VideoMetadata } from '../videos/entities/video.entity';

const execFileAsync = promisify(execFile);

const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 120_000;

export interface ProbeResult {
  durationSeconds: number;
  metadata: VideoMetadata;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

interface FfprobeFormat {
  duration?: string;
  bit_rate?: string;
  format_name?: string;
  size?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

@Injectable()
export class MediaProcessorService {
  async probe(filePath: string): Promise<ProbeResult> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: FFPROBE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
    );

    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const streams = parsed.streams ?? [];
    const format = parsed.format ?? {};

    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    if (!videoStream) {
      throw new Error('No video stream found in uploaded file');
    }

    const durationSeconds = format.duration ? parseFloat(format.duration) : 0;
    const bitrate = format.bit_rate ? parseInt(format.bit_rate, 10) : null;
    const fileSize = format.size ? parseInt(format.size, 10) : null;

    return {
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
      metadata: {
        width: typeof videoStream.width === 'number' ? videoStream.width : null,
        height:
          typeof videoStream.height === 'number' ? videoStream.height : null,
        codec: videoStream.codec_name ?? null,
        audioCodec: audioStream?.codec_name ?? null,
        bitrate: bitrate !== null && Number.isFinite(bitrate) ? bitrate : null,
        formatName: format.format_name ?? null,
        fileSize:
          fileSize !== null && Number.isFinite(fileSize) ? fileSize : null,
      },
    };
  }

  async generateThumbnail(
    videoFilePath: string,
    outputImagePath: string,
    seekSeconds: number,
  ): Promise<void> {
    const safeSeek = Math.max(0, seekSeconds);

    try {
      await this.runThumbnailFfmpeg(videoFilePath, outputImagePath, safeSeek);
      const info = await stat(outputImagePath);
      if (info.size > 0) {
        return;
      }
    } catch {
      // Fallback to frame at 0s if seek offset fails on very short videos
    }

    await this.runThumbnailFfmpeg(videoFilePath, outputImagePath, 0);
  }

  private async runThumbnailFfmpeg(
    videoFilePath: string,
    outputImagePath: string,
    seekSeconds: number,
  ): Promise<void> {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(seekSeconds),
        '-i',
        videoFilePath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        outputImagePath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS },
    );
  }
}
