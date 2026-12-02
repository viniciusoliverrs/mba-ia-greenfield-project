# phase-03-videos — Progress

**Status:** completed
**SIs:** 8/8 completed

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Compose Infrastructure
- **Status:** completed
- **Tests:** 7/7 passing (`src/config/env.validation.integration-spec.ts`)
- **Observations:** Used `cgr.dev/chainguard/minio:latest` because `minio/minio:latest` and `quay.io/minio/minio:latest` are no longer publicly pullable without auth. Verified `ffmpeg 5.1.9`, MinIO `/minio/health/live`, and Redis `PONG` inside the Compose network.

### SI-03.2 — Video Entity, VideoStatus Enum, and Database Migration
- **Status:** completed
- **Tests:** 5/5 passing (`src/database/migrations.integration-spec.ts`, `src/videos/entities/video.entity.integration-spec.ts`)
- **Observations:** Replaced concurrent `Promise.all` table drops in `migrations.integration-spec.ts` with a single `DROP TABLE IF EXISTS ... CASCADE` + enum drops to prevent PostgreSQL deadlocks.

### SI-03.3 — StorageModule and StorageService (S3/MinIO)
- **Status:** completed
- **Tests:** 4/4 passing (`src/storage/storage.service.spec.ts`, `src/storage/storage.service.integration-spec.ts`)
- **Observations:** Verified real MinIO bucket auto-provisioning, presigned multipart upload (`CreateMultipartUpload` → `PUT` → `CompleteMultipartUpload`), `HeadObject`, `GetObject` with `Range`, and thumbnail `PutObject`/`GetObject`.

### SI-03.4 — VideosModule: Upload Lifecycle, Slug Generation, and Queue Producer
- **Status:** completed
- **Tests:** 9/9 passing (`src/videos/utils/slug.util.spec.ts`, `src/videos/videos.service.spec.ts`, `src/videos/videos.service.integration-spec.ts`)
- **Observations:** Downgraded `@nestjs/bullmq` from `12.x` (ESM-only) to `^11.0.4` + `bullmq@^5.50.0` (CommonJS-compatible with NestJS 11 and Jest); updated `library-refs.md`, `context.md`, and `technical-decisions-phase-03-videos.md` to match. Verified real PostgreSQL + MinIO + Redis multipart upload and job enqueuing.

### SI-03.5 — Video Processing Worker (FFmpeg/ffprobe + BullMQ Consumer)
- **Status:** completed
- **Tests:** 4/4 passing (`src/worker/media-processor.service.integration-spec.ts`, `src/worker/video-processing.processor.integration-spec.ts`)
- **Observations:** Standalone NestJS worker (`src/worker.ts`, `WorkerModule`) extracts duration/metadata with `ffprobe`, generates JPEG thumbnail with `ffmpeg` via `execFile`, uploads thumbnail to MinIO, updates video to `ready` (or `failed` with `processing_error` on exhausted retries), and cleans temp files in `finally`.

### SI-03.6 — Video Lookup, HTTP Range Streaming (206), Download, and Thumbnail Endpoints
- **Status:** completed
- **Tests:** 11/11 passing (`src/videos/videos.service.spec.ts`)
- **Observations:** Implemented `GET /videos/:slug`, `GET /videos/:slug/stream` (206 Partial Content + `Accept-Ranges: bytes` + 416 on invalid range), `GET /videos/:slug/download` (`Content-Disposition: attachment`), and `GET /videos/:slug/thumbnail`.

### SI-03.7 — Swagger/OpenAPI Export and `api.http`
- **Status:** completed
- **Tests:** 9/9 passing (`src/openapi-export.integration-spec.ts`)
- **Observations:** Regenerated `nestjs-project/openapi.json` with all Phase 03 video endpoints and DTO schemas; appended Phase 03 requests to `nestjs-project/api.http`.

### SI-03.8 — End-to-End Test Suite (Full Pipeline with Real Infra)
- **Status:** completed
- **Tests:** 54/54 passing (`npm run test:e2e`: `videos.e2e-spec.ts`, `auth.e2e-spec.ts`, `swagger.e2e-spec.ts`, `app.e2e-spec.ts`)
- **Observations:** Added `--runInBand` to `test:e2e` script in `package.json` to prevent parallel DB truncation conflicts across E2E suites. Verified full upload → MinIO presigned PUT → BullMQ Redis enqueue → live `video-worker` FFmpeg/ffprobe processing → JPEG thumbnail → HTTP `Range` (`206 Partial Content`) streaming → attachment download → auth/limit/abort flows.
