# phase-03-videos — Library References

Pinned library versions verified against npm registry and NestJS 11 (`@nestjs/core@^11.0.1`) / Node 25 compatibility.

## `@nestjs/bullmq` (`^12.0.2`) & `bullmq` (`^6.7.10`)

- **Purpose:** Redis-backed background job queue for asynchronous video processing (`phase-03-videos/TD-01`).
- **Peer compatibility:** `@nestjs/core: ^10.0.0 || ^11.0.0 || ^12.0.0`, `@nestjs/common: ^10.0.0 || ^11.0.0 || ^12.0.0`, `bullmq: ^3.0.0 || ^4.0.0 || ^5.0.0 || ^6.0.0`.
- **Key APIs used:**
  - `BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: { host: cfg.host, port: cfg.port } }) })`
  - `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`
  - `@InjectQueue(VIDEO_PROCESSING_QUEUE)` + `queue.add(jobName, payload, { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 100, removeOnFail: 200 })`
  - `@Processor(VIDEO_PROCESSING_QUEUE)` extending `WorkerHost` implementing `async process(job: Job<VideoProcessJobPayload>)`
  - `@OnWorkerEvent('failed')` to handle terminal failures when `job.attemptsMade >= (job.opts.attempts ?? 1)`

## `@aws-sdk/client-s3` (`^3.1184.0`)

- **Purpose:** S3-compatible Object Storage operations against MinIO (dev/test) and AWS S3 (prod) (`phase-03-videos/TD-02`, `TD-03`, `TD-07`).
- **Key APIs used:**
  - `new S3Client({ region, endpoint, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })`
  - `HeadBucketCommand`, `CreateBucketCommand` (auto-ensure bucket in dev/test)
  - `CreateMultipartUploadCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`
  - `UploadPartCommand` (passed to presigner)
  - `PutObjectCommand` (upload generated thumbnail JPEG)
  - `GetObjectCommand({ Bucket, Key, Range })` (download to temp file in worker; stream with `Range` in API)
  - `HeadObjectCommand` (get content length / verify uploaded object exists)
  - `DeleteObjectCommand` (cleanup on abort/failure if needed)

## `@aws-sdk/s3-request-presigner` (`^3.1184.0`)

- **Purpose:** Generate short-lived presigned URLs for direct client-to-S3 multipart part uploads (`phase-03-videos/TD-03`).
- **Key APIs used:**
  - `getSignedUrl(s3PresignClient, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn })`
  - Note: uses a dedicated `S3Client` configured with `S3_PUBLIC_ENDPOINT` (defaults to `S3_ENDPOINT`) so presigned URLs are reachable by external clients while internal API/Worker calls use `S3_ENDPOINT` (`http://minio:9000`).

## Native Runtime Tools (No Extra npm Packages)

- **Node `crypto`:** `crypto.randomBytes` for 11-character URL-safe slug generation (`[A-Za-z0-9_-]`) (`phase-03-videos/TD-06`).
- **Node `child_process.execFile` + container `ffmpeg` / `ffprobe`:** Invoked without shell (`execFile('ffprobe', [...])`, `execFile('ffmpeg', [...])`) in `video-worker` container to extract duration/metadata JSON and JPEG thumbnail (`phase-03-videos/TD-04`).
