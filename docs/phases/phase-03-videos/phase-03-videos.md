---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-02T17:11:00-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-02T17:12:00-03:00"
  docs/phases/phase-03-videos/validation.md: "2026-12-02T17:12:00-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-02T17:12:00-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend video upload and processing pipeline: S3-compatible object storage (MinIO), Redis/BullMQ background queue, isolated FFmpeg video worker container, multipart presigned uploads up to 10GB with automatic draft pre-registration, automatic metadata extraction and thumbnail generation, unique video slugs, HTTP `Range` (`206 Partial Content`) streaming, and file download.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Compose Infrastructure

**Description:** Install Phase 03 dependencies (`@nestjs/bullmq`, `bullmq`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`), create `storage` and `queue` config namespaces (`registerAs`), extend Joi env validation and `.env.example`, and add `minio`, `redis`, and `video-worker` (with FFmpeg) to `nestjs-project/compose.yaml`.

**Technical actions:**

- Install dependencies in `nestjs-project/`: `@nestjs/bullmq@^12.0.2`, `bullmq@^6.7.10`, `@aws-sdk/client-s3@^3.1184.0`, `@aws-sdk/s3-request-presigner@^3.1184.0`
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_FORCE_PATH_STYLE`, `S3_PRESIGNED_URL_EXPIRES_IN`
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST`, `REDIS_PORT`, `VIDEO_PROCESSING_CONCURRENCY`
- Update `src/config/env.validation.ts` and `src/app.module.ts` (`ConfigModule.forRoot({ load: [...] })`)
- Update `nestjs-project/.env.example` and `.env` with Docker Compose service-name defaults (`minio`, `redis`)
- Update `nestjs-project/Dockerfile.dev` (add `ffmpeg` so integration/e2e tests in `nestjs-api` can also generate synthetic test videos) and create `nestjs-project/Dockerfile.worker` (Node 25 + `ffmpeg`, runs `npm run start:worker:dev` or compiled worker)
- Update `nestjs-project/compose.yaml` to add `minio` (image `minio/minio`, ports `9000` & `9001`, healthcheck), `redis` (image `redis:7-alpine`, port `6379`, healthcheck), and `video-worker` (depends on `db`, `redis`, `minio`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | Validates new S3 and Redis env variables and defaults |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` starts `db`, `mailpit`, `minio`, `redis`, `nestjs-api`, and `video-worker` healthy/running
- `minio` responds on `http://minio:9000/minio/health/live` from inside the Docker network
- `redis` responds `PONG` to `redis-cli ping`
- `video-worker` container has `ffmpeg` and `ffprobe` available

---

### SI-03.2 — Video Entity, VideoStatus Enum, and Database Migration

**Description:** Create the `Video` entity linked to `Channel` (many-to-one) with status lifecycle enum, storage keys, metadata fields, unique slug, and multipart upload tracking, plus the versioned TypeORM migration.

**Technical actions:**

- Create `src/videos/enums/video-status.enum.ts` — `VideoStatus` (`DRAFT = 'draft'`, `PROCESSING = 'processing'`, `READY = 'ready'`, `FAILED = 'failed'`)
- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` matching the Data Model specification below
- Create migration `src/database/migrations/<timestamp>-CreateVideos.ts` creating `videos_status_enum` and `videos` table with FK to `channels(id)` (`ON DELETE CASCADE`), unique index on `slug`, and index on `(channel_id, status)`
- Update `src/database/migrations.integration-spec.ts` to cover `videos` table and clean up enum types (`verification_tokens_type_enum`, `videos_status_enum`) on setup

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Persistence, FK to `channels`, unique `slug` constraint, default `draft` status, JSONB `metadata` storage |
| `src/database/migrations.integration-spec.ts` | Integration | Runs all 3 migrations cleanly and reverts `CreateVideos` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table and `videos_status_enum`
- Duplicate `slug` insertion raises a PostgreSQL unique constraint error (`23505`)
- Deleting a `Channel` cascades or enforces FK integrity as defined in the migration

---

### SI-03.3 — StorageModule and StorageService (S3/MinIO)

**Description:** Implement the reusable S3-compatible `StorageModule` and `StorageService` encapsulating AWS SDK v3 operations against MinIO/S3, including automatic bucket initialization, multipart upload lifecycle, presigned part URLs, object upload, streaming read with `Range`, and object metadata/delete.

**Technical actions:**

- Create `src/storage/storage.module.ts` and `src/storage/storage.service.ts`
- Configure two `S3Client` instances inside `StorageService`:
  - `s3Client` pointing to `S3_ENDPOINT` (`http://minio:9000`) for all container-to-MinIO calls
  - `s3PresignClient` pointing to `S3_PUBLIC_ENDPOINT` (defaults to `S3_ENDPOINT`) for generating presigned part upload URLs
- Implement `ensureBucket()` (called on module init / idempotent `HeadBucket` → `CreateBucket`)
- Implement `createMultipartUpload(key, contentType)`, `getPresignedPartUrl(key, uploadId, partNumber)`, `completeMultipartUpload(key, uploadId, parts)`, `abortMultipartUpload(key, uploadId)`
- Implement `putObject(key, body, contentType)`, `getObjectStream(key, range?)`, `downloadObjectToFile(key, destinationPath)`, `headObject(key)`, `deleteObject(key)`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | Key helpers, command construction, presigned URL delegation |
| `src/storage/storage.service.integration-spec.ts` | Integration | Real MinIO bucket creation, multipart upload (create → presigned PUT → complete), `headObject`, `getObjectStream` with `Range`, `putObject`, `deleteObject` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `StorageService` connects to real `minio` container, auto-creates bucket if missing, completes a real multipart upload via presigned URL, and streams byte ranges back accurately

---

### SI-03.4 — VideosModule: Upload Lifecycle, Slug Generation, and Queue Producer

**Description:** Create `VideosModule`, domain exceptions, unique slug utility, upload DTOs, `VideosService`, and `VideosController` endpoints for initiating multipart uploads (creating `draft` video), generating presigned part URLs, completing uploads (transitioning to `processing` and enqueuing BullMQ job), and aborting uploads.

**Technical actions:**

- Add video domain exceptions in `src/common/exceptions/video.exceptions.ts` (extending `DomainException` — see Error Catalog)
- Create `src/videos/utils/slug.util.ts` — generates 11-char URL-safe random ID (`[A-Za-z0-9_-]`) using `crypto.randomBytes`
- Create `src/videos/constants/video.constants.ts` — `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `VIDEO_PROCESS_JOB = 'process-video'`, `MAX_VIDEO_SIZE_BYTES = 10 * 1024 * 1024 * 1024` (10GB), `DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024` (10MB), `ALLOWED_VIDEO_MIME_TYPES`
- Create DTOs in `src/videos/dto/`: `InitiateUploadDto`, `GetPartUrlDto`, `CompleteUploadDto` (with nested `CompletedPartDto`), `VideoResponseDto`
- Configure `BullModule.forRootAsync` in `AppModule` and `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` in `VideosModule`
- Implement `VideosService`:
  - `initiateUpload(userId, dto)`: resolves user's channel via `ChannelsService`, validates size/mimeType, creates `Video` (`status: draft`, unique `slug` with savepoint collision retry), calls `StorageService.createMultipartUpload`, persists `storageKey` and `uploadId`, returns upload session info
  - `getUploadPartUrl(userId, videoId, dto)`: verifies channel ownership, `draft` status, valid `partNumber`, returns `{ partNumber, url, expiresIn }`
  - `completeUpload(userId, videoId, dto)`: verifies channel ownership and `draft` status, calls `StorageService.completeMultipartUpload`, updates `status = processing`, clears `uploadId`, enqueues `process-video` job on BullMQ with retry/backoff policy
  - `abortUpload(userId, videoId)`: verifies ownership and `draft` status, aborts multipart upload in S3, deletes draft video record
  - `findBySlug(slug)` and `findByIdForOwner(userId, videoId)`
- Implement `VideosController` with Swagger decorators (`@ApiTags('videos')`, `@ApiBearerAuth()`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/utils/slug.util.spec.ts` | Unit | Length = 11, URL-safe charset, uniqueness across samples |
| `src/videos/videos.service.spec.ts` | Unit | Upload initiation, 10GB validation, ownership checks, state transitions, queue enqueue |
| `src/videos/videos.service.integration-spec.ts` | Integration | Real PostgreSQL + MinIO + Redis: draft creation, unique slug, multipart complete, BullMQ job enqueued |

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- `POST /videos/uploads/initiate` creates a `draft` video in DB with a unique 11-char slug and returns `uploadId` and `partSize`
- Files > 10GB or unsupported MIME types are rejected with 400
- Only the channel owner can request part URLs, complete, or abort an upload (403 for other users)
- `POST /videos/:id/uploads/complete` transitions video to `processing` and enqueues a job in Redis/BullMQ

---

### SI-03.5 — Video Processing Worker (FFmpeg/ffprobe + BullMQ Consumer)

**Description:** Implement the standalone NestJS worker application (`src/worker.ts` + `WorkerModule`), `MediaProcessorService` (wrapping `ffprobe` and `ffmpeg` via `child_process.execFile`), and `VideoProcessingProcessor` (BullMQ `WorkerHost`) that downloads the uploaded video, extracts duration and metadata, generates and uploads the JPEG thumbnail, and updates video status to `ready` or `failed`.

**Technical actions:**

- Create `src/worker/media-processor.service.ts`:
  - `probe(filePath)`: runs `execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath])` and parses `{ durationSeconds, width, height, codec, audioCodec, bitrate, formatName, fileSize }`
  - `generateThumbnail(filePath, outputPath, seekSeconds)`: runs `execFile('ffmpeg', ['-y', '-ss', String(seekSeconds), '-i', filePath, '-frames:v', '1', '-q:v', '2', outputPath])` (with fallback to `0` seconds if video is shorter than seek offset)
- Create `src/worker/video-processing.processor.ts`:
  - `@Processor(VIDEO_PROCESSING_QUEUE)` extending `WorkerHost`
  - Loads video by `videoId`, skips gracefully if not found or already `ready`
  - Downloads video from MinIO to `/tmp/streamtube-<videoId>-<random>.tmp`
  - Runs `probe` and `generateThumbnail` (at `min(Math.floor(duration * 0.1), 5)` seconds)
  - Uploads thumbnail to `thumbnails/{channelId}/{videoId}/thumbnail.jpg` via `StorageService.putObject`
  - Updates `videos` row: `status = 'ready'`, `duration_seconds`, `metadata`, `thumbnail_key`, `processing_error = null`, `processed_at = new Date()`
  - Always removes temporary files in `finally`
  - `@OnWorkerEvent('failed')`: when `job.attemptsMade >= (job.opts.attempts ?? 1)`, marks video `status = 'failed'` and persists `processing_error`
- Create `src/worker/worker.module.ts` and `src/worker.ts` (`NestFactory.createApplicationContext(WorkerModule)`)
- Add npm scripts in `package.json`: `"start:worker": "ts-node -r tsconfig-paths/register src/worker.ts"`, `"start:worker:prod": "node dist/worker"`
- Wire `video-worker` container in `compose.yaml` to run the worker entrypoint automatically

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/media-processor.service.integration-spec.ts` | Integration | Generates real MP4 via `ffmpeg`, verifies `probe` extracts accurate duration/resolution/codec and `generateThumbnail` creates valid JPEG |
| `src/worker/video-processing.processor.integration-spec.ts` | Integration | Real MinIO + PostgreSQL + FFmpeg: processes uploaded MP4 → status `ready`, thumbnail stored in MinIO, duration/metadata saved; invalid/corrupt file → marks `failed` with `processing_error` |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- Worker container boots cleanly via `docker compose up -d` and connects to PostgreSQL, MinIO, and Redis
- Processing a real MP4 video updates DB status to `ready`, populates `duration_seconds` and `metadata`, and saves a valid JPEG thumbnail to MinIO
- Corrupted/unreadable video marks DB status `failed` with `processing_error` after retries are exhausted

---

### SI-03.6 — Video Lookup, HTTP Range Streaming (206), Download, and Thumbnail Endpoints

**Description:** Add public/authenticated video read endpoints: video details by unique slug, progressive streaming with HTTP `Range` (`206 Partial Content`), full file download (`Content-Disposition: attachment`), and thumbnail delivery.

**Technical actions:**

- Add methods to `VideosService`:
  - `getVideoBySlug(slug)`: returns video details (includes `streamUrl`, `downloadUrl`, `thumbnailUrl`)
  - `getVideoStream(slug, rangeHeader?)`: validates video exists and `status === VideoStatus.READY`, parses/validates `Range` header (`bytes=start-end`), calls `StorageService.headObject` + `StorageService.getObjectStream(key, range)`, returns `{ stream, contentType, contentLength, totalSize, start, end, isPartial }`
  - `getVideoDownload(slug)`: validates `status === VideoStatus.READY`, returns stream + sanitized filename (`<title>.<ext>`) + `contentType` + `contentLength`
  - `getVideoThumbnail(slug)`: validates `status === VideoStatus.READY` and `thumbnailKey` exists, returns stream + `image/jpeg`
- Add endpoints to `VideosController`:
  - `@Public() @Get(':slug')` — get video metadata by unique slug
  - `@Public() @Get(':slug/stream')` — stream with `Accept-Ranges: bytes`, `206 Partial Content` + `Content-Range` when `Range` header present, `200 OK` otherwise, `416 Range Not Satisfiable` on invalid range
  - `@Public() @Get(':slug/download')` — stream with `Content-Disposition: attachment; filename="..."`
  - `@Public() @Get(':slug/thumbnail')` — stream JPEG thumbnail

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Range header parsing, 416 invalid range, 409/404 when video not `ready` |

**Dependencies:** SI-03.4, SI-03.5

**Acceptance criteria:**

- `GET /videos/:slug/stream` with `Range: bytes=0-1023` returns `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range: bytes 0-1023/<total>`, and exact 1024 bytes
- `GET /videos/:slug/download` returns `200 OK` with `Content-Disposition: attachment` and complete video bytes
- `GET /videos/:slug/thumbnail` returns `200 OK` with `Content-Type: image/jpeg`
- Attempting to stream or download a `draft`, `processing`, or `failed` video returns `409 Conflict` (`VIDEO_NOT_READY`)

---

### SI-03.7 — Swagger/OpenAPI Export and `api.http`

**Description:** Ensure all new video endpoints and DTOs are fully documented in Swagger/OpenAPI, regenerate `nestjs-project/openapi.json`, and add video upload/stream/download examples to `nestjs-project/api.http`.

**Technical actions:**

- Verify all DTOs and endpoints in `VideosController` have `@ApiOperation`, `@ApiResponse`, `@ApiProperty` decorators
- Run `npm run openapi:export` inside `nestjs-api` container and verify `openapi-export.integration-spec.ts` passes
- Update `nestjs-project/api.http` with Phase 03 endpoints

**Dependencies:** SI-03.6

**Acceptance criteria:**

- `src/openapi-export.integration-spec.ts` and `test/swagger.e2e-spec.ts` pass
- All video endpoints appear in `nestjs-project/openapi.json`

---

### SI-03.8 — End-to-End Test Suite (Full Pipeline with Real Infra)

**Description:** Create `nestjs-project/test/videos.e2e-spec.ts` exercising the full Phase 03 flow end-to-end against real PostgreSQL, real MinIO, real Redis, and real FFmpeg processing: register/login → initiate multipart upload (draft created) → upload part via presigned URL directly to MinIO → complete upload → worker processes video → poll until `ready` → verify duration, metadata, thumbnail, unique slug → HTTP `Range` (`206 Partial Content`) streaming → download → authorization (401/403) and error cases (400/404/409/416).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Full upload → processing → thumbnail → Range streaming → download + auth/error contracts |

**Dependencies:** SI-03.5, SI-03.6, SI-03.7

**Acceptance criteria:**

- `npm run test:e2e` passes all suites including `videos.e2e-spec.ts`
- `npm test -- --runInBand`, `npx tsc --noEmit`, and `npm run lint` all pass with exit code 0

---

## Technical Specifications

### Data Model

#### Table: `videos`

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| `id` | `uuid` | `PK`, `DEFAULT uuid_generate_v4()` | Internal primary key |
| `channel_id` | `uuid` | `NOT NULL`, `FK → channels(id) ON DELETE CASCADE` | Owning channel |
| `slug` | `varchar(16)` | `NOT NULL`, `UNIQUE` | 11-char URL-safe unique public ID |
| `title` | `varchar(200)` | `NOT NULL` | Initial title (defaults to filename stem if omitted) |
| `original_filename` | `varchar(255)` | `NOT NULL` | Original uploaded filename |
| `mime_type` | `varchar(100)` | `NOT NULL` | Validated video MIME type (e.g. `video/mp4`) |
| `file_size` | `bigint` | `NOT NULL` | Declared/actual size in bytes (up to 10GB = `10737418240`) |
| `status` | `videos_status_enum` | `NOT NULL`, `DEFAULT 'draft'` | `'draft' \| 'processing' \| 'ready' \| 'failed'` |
| `storage_key` | `varchar(500)` | `NOT NULL` | S3 key: `videos/{channelId}/{videoId}/original.{ext}` |
| `thumbnail_key` | `varchar(500)` | `NULL` | S3 key: `thumbnails/{channelId}/{videoId}/thumbnail.jpg` |
| `upload_id` | `varchar(255)` | `NULL` | Active S3 multipart `UploadId` (cleared on complete/abort) |
| `duration_seconds` | `double precision` | `NULL` | Extracted duration from `ffprobe` |
| `metadata` | `jsonb` | `NULL` | `{ width, height, codec, audioCodec, bitrate, formatName, fileSize }` |
| `processing_error` | `text` | `NULL` | Sanitized error message when `status = 'failed'` |
| `processed_at` | `timestamp` | `NULL` | Timestamp when worker finished processing |
| `created_at` | `timestamp` | `NOT NULL`, `DEFAULT now()` | Record creation time |
| `updated_at` | `timestamp` | `NOT NULL`, `DEFAULT now()` | Last update time |

**Indexes:**
- `UQ_videos_slug` (`UNIQUE` on `slug`)
- `IDX_videos_channel_status` (`(channel_id, status)`)

---

### API Contracts

#### 1. `POST /videos/uploads/initiate` (Authenticated)
- **Request body (`InitiateUploadDto`):**
  ```json
  {
    "title": "My First Video",
    "filename": "demo.mp4",
    "mimeType": "video/mp4",
    "fileSize": 104857600
  }
  ```
- **Response `201 Created`:**
  ```json
  {
    "videoId": "uuid",
    "slug": "aB3dE5fG7hJ",
    "status": "draft",
    "uploadId": "s3-multipart-upload-id",
    "partSize": 10485760,
    "totalParts": 10
  }
  ```

#### 2. `POST /videos/:id/uploads/part-url` (Authenticated, Owner)
- **Request body (`GetPartUrlDto`):**
  ```json
  { "partNumber": 1 }
  ```
- **Response `200 OK`:**
  ```json
  {
    "partNumber": 1,
    "url": "http://.../streamtube-media/videos/...?uploadId=...&partNumber=1&X-Amz-Signature=...",
    "expiresIn": 900
  }
  ```

#### 3. `POST /videos/:id/uploads/complete` (Authenticated, Owner)
- **Request body (`CompleteUploadDto`):**
  ```json
  {
    "parts": [
      { "partNumber": 1, "etag": "\"abc123\"" }
    ]
  }
  ```
- **Response `200 OK`:**
  ```json
  {
    "id": "uuid",
    "slug": "aB3dE5fG7hJ",
    "title": "My First Video",
    "status": "processing"
  }
  ```

#### 4. `POST /videos/:id/uploads/abort` (Authenticated, Owner)
- **Response `204 No Content`**

#### 5. `GET /videos/:slug` (Public)
- **Response `200 OK`:**
  ```json
  {
    "id": "uuid",
    "channelId": "uuid",
    "slug": "aB3dE5fG7hJ",
    "title": "My First Video",
    "status": "ready",
    "mimeType": "video/mp4",
    "fileSize": 104857600,
    "durationSeconds": 12.5,
    "metadata": {
      "width": 1280,
      "height": 720,
      "codec": "h264",
      "audioCodec": "aac",
      "bitrate": 1200000,
      "formatName": "mov,mp4,m4a,3gp,3g2,mj2"
    },
    "streamUrl": "/videos/aB3dE5fG7hJ/stream",
    "downloadUrl": "/videos/aB3dE5fG7hJ/download",
    "thumbnailUrl": "/videos/aB3dE5fG7hJ/thumbnail",
    "processingError": null,
    "processedAt": "2026-12-02T20:00:00.000Z",
    "createdAt": "2026-12-02T19:59:00.000Z",
    "updatedAt": "2026-12-02T20:00:00.000Z"
  }
  ```

#### 6. `GET /videos/:slug/stream` (Public)
- **Headers (optional):** `Range: bytes=0-1048575`
- **Response `206 Partial Content`** (when `Range` present):
  - `Accept-Ranges: bytes`
  - `Content-Range: bytes <start>-<end>/<total>`
  - `Content-Length: <chunkLength>`
  - `Content-Type: <video.mimeType>`
- **Response `200 OK`** (when no `Range` header): full streamed body with `Accept-Ranges: bytes`.

#### 7. `GET /videos/:slug/download` (Public)
- **Response `200 OK`:**
  - `Content-Disposition: attachment; filename="<sanitized-filename>"`
  - `Content-Type: <video.mimeType>`
  - `Content-Length: <total>`

#### 8. `GET /videos/:slug/thumbnail` (Public)
- **Response `200 OK`:**
  - `Content-Type: image/jpeg`
  - `Cache-Control: public, max-age=86400`

---

### Authorization Matrix

| Endpoint | Access | Rule |
|----------|--------|------|
| `POST /videos/uploads/initiate` | Authenticated (JWT) | Creates draft under the authenticated user's own `Channel` |
| `POST /videos/:id/uploads/part-url` | Authenticated (JWT) | Caller must own `video.channelId` (`403` otherwise) and `video.status === 'draft'` |
| `POST /videos/:id/uploads/complete` | Authenticated (JWT) | Caller must own `video.channelId` (`403` otherwise) and `video.status === 'draft'` |
| `POST /videos/:id/uploads/abort` | Authenticated (JWT) | Caller must own `video.channelId` (`403` otherwise) and `video.status === 'draft'` |
| `GET /videos/:slug` | Public (`@Public()`) | Accessible by slug (anonymous or authenticated) |
| `GET /videos/:slug/stream` | Public (`@Public()`) | Accessible when `video.status === 'ready'` (`409` otherwise) |
| `GET /videos/:slug/download` | Public (`@Public()`) | Accessible when `video.status === 'ready'` (`409` otherwise) |
| `GET /videos/:slug/thumbnail` | Public (`@Public()`) | Accessible when `video.status === 'ready'` and `thumbnailKey` is present |

---

### Error Catalog

| Exception Class | HTTP Status | Error Code | Trigger |
|-----------------|-------------|------------|---------|
| `VideoNotFoundException` | 404 | `VIDEO_NOT_FOUND` | Video ID or slug does not exist |
| `VideoOwnershipException` | 403 | `VIDEO_FORBIDDEN` | Authenticated user does not own the video's channel |
| `InvalidVideoStatusException` | 409 | `INVALID_VIDEO_STATUS` | Upload operation attempted on non-`draft` video |
| `VideoNotReadyException` | 409 | `VIDEO_NOT_READY` | Stream, download, or thumbnail requested while video is not `ready` |
| `UnsupportedVideoFormatException` | 400 | `UNSUPPORTED_VIDEO_FORMAT` | MIME type not in allowed video formats |
| `VideoFileTooLargeException` | 400 | `VIDEO_FILE_TOO_LARGE` | `fileSize` exceeds 10GB (`10737418240` bytes) |
| `InvalidRangeException` | 416 | `INVALID_RANGE` | Malformed or out-of-bounds HTTP `Range` header |
| `UploadCompletionFailedException` | 400 | `UPLOAD_COMPLETION_FAILED` | S3 `CompleteMultipartUpload` rejected parts/ETags |

---

### Events / Messages (BullMQ)

- **Queue Name:** `video-processing`
- **Job Name:** `process-video`
- **Producer:** `VideosService.completeUpload()` (`nestjs-api`)
- **Consumer:** `VideoProcessingProcessor` (`video-worker` container)
- **Payload (`VideoProcessJobPayload`):**
  ```ts
  export interface VideoProcessJobPayload {
    videoId: string;
    channelId: string;
    storageKey: string;
  }
  ```
- **Job Options:**
  - `attempts: 3`
  - `backoff: { type: 'exponential', delay: 2000 }`
  - `removeOnComplete: 100`
  - `removeOnFail: 200`
- **Idempotency & Failure Policy:**
  - If video is already `ready` or deleted, worker returns cleanly without error.
  - On transient error (attempts 1–2), video remains `processing` and BullMQ retries with exponential backoff.
  - On terminal failure (`attemptsMade >= attempts`), `@OnWorkerEvent('failed')` updates `videos.status = 'failed'` and stores sanitized `processing_error`.

---

## Dependency Map

```mermaid
flowchart TD
  SI031["SI-03.1: Infra, Deps & Config"] --> SI032["SI-03.2: Video Entity & Migration"]
  SI031 --> SI033["SI-03.3: StorageModule (S3/MinIO)"]
  SI032 --> SI034["SI-03.4: Videos Upload & Queue Producer"]
  SI033 --> SI034
  SI032 --> SI035["SI-03.5: Video Worker (FFmpeg + BullMQ)"]
  SI033 --> SI035
  SI034 --> SI035
  SI034 --> SI036["SI-03.6: Lookup, Streaming (206), Download & Thumbnail"]
  SI035 --> SI036
  SI036 --> SI037["SI-03.7: Swagger/OpenAPI & api.http"]
  SI037 --> SI038["SI-03.8: Full E2E Suite"]
```

---

## Deliverables

- Object storage (`minio`), job queue (`redis`), and video worker (`video-worker` with FFmpeg) running via `nestjs-project/compose.yaml`
- `videos` database migration and `Video` entity linked 1:1/N:1 to `Channel`
- Multipart presigned upload supporting up to 10GB without passing binary payloads through the API, creating a `draft` video on initiate
- Automatic background video processing extracting duration/metadata via `ffprobe` and generating a JPEG thumbnail via `ffmpeg`
- Unique collision-free 11-char URL slug per video
- HTTP `Range` (`206 Partial Content`) streaming, file download (`Content-Disposition: attachment`), and thumbnail delivery
- Full passing test pyramid (unit, integration with real Postgres/MinIO/Redis/FFmpeg, E2E) + `tsc --noEmit` + `npm run lint`
