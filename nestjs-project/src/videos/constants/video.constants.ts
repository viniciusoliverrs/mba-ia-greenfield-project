export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_PROCESS_JOB = 'process-video';

/** 10 GB in bytes */
export const MAX_VIDEO_SIZE_BYTES = 10 * 1024 * 1024 * 1024;

/** 10 MB default multipart chunk size (S3 minimum is 5 MB for non-final parts) */
export const DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024;

/** S3 maximum parts per multipart upload */
export const MAX_MULTIPART_PARTS = 10_000;

export const ALLOWED_VIDEO_MIME_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
  'video/mpeg',
]);

export interface VideoProcessJobPayload {
  videoId: string;
  channelId: string;
  storageKey: string;
}
