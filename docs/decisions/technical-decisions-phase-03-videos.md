---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-02
scope_description: "Backend architecture for video upload (up to 10GB), object storage (S3/MinIO), background job queue, FFmpeg video worker, unique video URLs, HTTP Range streaming, and video download."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend API and video processing worker: object storage integration (MinIO/S3), BullMQ job queue, multipart upload endpoints with draft pre-registration, FFmpeg/ffprobe worker for metadata and thumbnail extraction, unique slug generation, HTTP Range streaming, and download.
- `next-frontend/` — Out of scope for Phase 03: video upload and player UI screens are deferred to Phases 04–05 per project scope. No open decision in this document.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/project-plan.md` and `docs/diagrams/software-arch.mermaid` leave the Message Queue technology explicitly open (`TBD`). Video processing (FFmpeg/ffprobe) is CPU/IO-intensive and asynchronous — the API must enqueue jobs upon upload completion and a separate worker must consume them with retries, backoff, and failure tracking.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq` + `bullmq`)
- Redis-backed job queue with official NestJS integration (`@nestjs/bullmq@^12.0.2` + `bullmq@^6.7.x`, both NestJS 11 compatible). Supports exponential backoff retries, concurrency limits, job state inspection, stalled-job recovery, and dead-letter handling natively.
- **Pros:** First-class NestJS module (`BullModule.forRootAsync`, `@Processor`, `WorkerHost`). Minimal operational footprint (single `redis:7-alpine` container). Built-in retry/backoff, job progress, and concurrency controls. Redis also unlocks future caching/distributed rate-limiting.
- **Cons:** Adds Redis as a new infrastructure service in `compose.yaml`. Queue durability depends on Redis persistence (AOF) rather than PostgreSQL transactions.

### Option B: pg-boss (PostgreSQL-backed queue)
- Uses the existing PostgreSQL 17 database (`SKIP LOCKED`) to store and poll jobs via `pg-boss`.
- **Pros:** Zero new infrastructure containers. Transactional enqueueing with video state updates in the same DB transaction.
- **Cons:** Polling-based (higher latency/DB load under heavy concurrency). No official NestJS integration module. Mixes transient job queue churn with transactional application tables.

### Option C: RabbitMQ (`@nestjs/microservices` / `amqplib`)
- AMQP message broker with exchanges, bindings, and dead-letter queues.
- **Pros:** Strong delivery guarantees, rich routing topologies, decoupled across polyglot services.
- **Cons:** Heavier container footprint (Erlang VM) and higher configuration complexity (exchanges, DLX, manual retry queues) for a single-queue Node.js/NestJS workload.

**Recommendation:** **Option A (BullMQ + Redis)** — Provides official NestJS 11 integration (`@nestjs/bullmq`), built-in retry/backoff and stalled-job recovery, and a lightweight `redis:7-alpine` container without coupling job polling churn to PostgreSQL.

**Decision:** A (BullMQ + Redis)

**Libraries:** `@nestjs/bullmq@^12.0.2`, `bullmq@^6.7.10`

---

## TD-02: Object Storage Bucket Layout & Client SDK

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The architecture already specifies S3-compatible object storage (MinIO locally via Docker Compose, AWS S3 in production). The decision is how to organize buckets/object keys and which S3 SDK to use for API and worker operations.

**Options:**

### Option A: Single Bucket with Structured Key Prefixes + AWS SDK v3
- One configurable bucket (default `streamtube-media`) with deterministic prefixes: `videos/{channelId}/{videoId}/original.{ext}` and `thumbnails/{channelId}/{videoId}/thumbnail.jpg`. Uses official modular `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` with `forcePathStyle: true` for MinIO compatibility.
- **Pros:** Simpler bucket provisioning and IAM/policy configuration. Clean logical separation by channel and video ID. Official AWS SDK v3 is modular, TypeScript-native, and identical between MinIO and AWS S3.
- **Cons:** Lifecycle policies (e.g., expiring incomplete multipart uploads) apply per prefix rather than per bucket.

### Option B: Separate Buckets (`videos` and `thumbnails`) + AWS SDK v3
- Two buckets provisioned at startup: one for raw video files, one for generated thumbnails.
- **Pros:** Independent bucket-level policies (e.g., public-read for thumbnails, private for videos).
- **Cons:** Doubles bucket provisioning, env vars, and initialization complexity in dev/test while still requiring API-level access control for draft/unlisted videos.

### Option C: MinIO-specific JS Client (`minio`)
- Uses the `minio` npm package instead of `@aws-sdk/client-s3`.
- **Pros:** Slightly shorter API for basic MinIO operations.
- **Cons:** Non-standard SDK compared to AWS S3; lacks first-class multipart presigned part URL ergonomics and diverges from AWS S3 production tooling.

**Recommendation:** **Option A (Single Bucket with Structured Key Prefixes + AWS SDK v3)** — Minimizes provisioning complexity while preserving clean key isolation (`videos/{channelId}/{videoId}/...` and `thumbnails/{channelId}/{videoId}/...`) and 100% AWS S3 API parity via `@aws-sdk/client-s3`.

**Decision:** A (Single Bucket with Structured Key Prefixes + AWS SDK v3)

**Libraries:** `@aws-sdk/client-s3@^3.1184.0`, `@aws-sdk/s3-request-presigner@^3.1184.0`

---

## TD-03: Large Video Upload Strategy (up to 10GB)

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** Videos up to 10GB must upload without blocking or exhausting memory/bandwidth on the NestJS API, and the video must be pre-registered as a `draft` when the upload starts. Note that S3/MinIO single-request `PUT` objects have a hard 5GB limit, making multipart upload mandatory for 10GB files.

**Options:**

### Option A: S3 Multipart Upload with Presigned Part URLs
- 3-step handshake orchestrated by the API while binary bytes flow directly from client to MinIO/S3:
  1. `POST /videos/uploads/initiate` — validates metadata (title, filename, mimeType, fileSize <= 10GB), creates the `Video` row in PostgreSQL with `status = 'draft'` and unique `slug`, calls S3 `CreateMultipartUpload`, and returns `{ videoId, slug, uploadId, partSize, totalParts }`.
  2. `POST /videos/:id/uploads/part-url` — validates ownership and `draft` status, returns a short-lived presigned `UploadPartCommand` URL for a given `partNumber`.
  3. `POST /videos/:id/uploads/complete` — validates ownership, calls S3 `CompleteMultipartUpload` with `[{ partNumber, etag }]`, transitions `status` from `draft` to `processing`, and enqueues the `video.process` job in BullMQ.
  4. `POST /videos/:id/uploads/abort` — cancels an in-progress multipart upload in S3 and cleans up or marks the draft aborted.
- **Pros:** Supports up to 5TB (well beyond 10GB). Zero video bytes pass through the NestJS API (no event-loop or memory pressure). Client can upload parts in parallel and retry individual failed parts. Draft pre-registration happens atomically at initiation.
- **Cons:** Client must split files into parts (e.g., 10MB–100MB chunks) and collect `ETag` headers before calling complete. Requires separate internal (`S3_ENDPOINT`) and public (`S3_PUBLIC_ENDPOINT`) endpoints for presigned URLs in Docker environments.

### Option B: Single Presigned PUT URL
- API returns a single presigned `PutObjectCommand` URL.
- **Pros:** Simplest client flow (1 request to upload).
- **Cons:** Hard S3/MinIO limit of 5GB per single PUT — **fails the 10GB requirement**. No partial retry on network failure.

### Option C: tus Resumable Upload Server (`@tus/server`)
- Runs a dedicated tus protocol server or middleware that buffers/forwards chunks to S3.
- **Pros:** Standardized resumable protocol with official JS clients.
- **Cons:** Traffic still flows through the tus server layer (extra proxy hop/infra container) and adds protocol complexity compared to native S3 multipart.

**Recommendation:** **Option A (S3 Multipart Upload with Presigned Part URLs)** — Only native S3 strategy that supports 10GB files with zero binary load on the NestJS API, partial retries, and clean atomic `draft` pre-registration at initiation.

**Decision:** A (S3 Multipart Upload with Presigned Part URLs)

**Libraries:** `@aws-sdk/client-s3@^3.1184.0`, `@aws-sdk/s3-request-presigner@^3.1184.0`

---

## TD-04: Video Worker Architecture & Media Processing (FFmpeg/ffprobe)

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** After upload completion, a background worker must inspect the uploaded video to extract duration and technical metadata (codec, resolution, bitrate, file size) and generate a JPEG thumbnail from a video frame, then persist results in MinIO and PostgreSQL.

**Options:**

### Option A: Separate Docker Container Running NestJS Standalone Worker + Native `execFile` (`ffprobe`/`ffmpeg`)
- Dedicated `video-worker` service in `compose.yaml` built from a Dockerfile with `ffmpeg` installed. Uses a separate NestJS standalone entrypoint (`src/worker.ts` via `NestFactory.createApplicationContext(WorkerModule)`) sharing entities, config, storage, and queue modules from `nestjs-project/`. Executes `ffprobe` (JSON output) and `ffmpeg` (extract JPEG frame at 10% duration or 1s fallback) via Node's `child_process.execFile` (no shell, explicit timeouts), downloading the video to a temporary file in `/tmp` cleaned up in `finally`.
- **Pros:** True container/process isolation (CPU/memory heavy FFmpeg never impacts API latency) while sharing 100% of TypeORM entities, DTOs, and config with zero code duplication. Native `execFile` avoids deprecated `fluent-ffmpeg` (archived May 2025) and prevents shell injection.
- **Cons:** Shares the `nestjs-project/` codebase, so worker container rebuilds when `Dockerfile.worker` changes. Temporary disk space needed during processing (cleaned up immediately after job finishes).

### Option B: In-process BullMQ Worker Inside `nestjs-api`
- Register the BullMQ processor inside `AppModule` so the API container processes videos directly.
- **Pros:** No extra container in `compose.yaml`.
- **Cons:** Violates architecture diagram (`Video Worker` is a separate container) and risks starving the API process under FFmpeg CPU/RAM load.

### Option C: Separate Standalone Microservice Repository/Package + `fluent-ffmpeg`
- Build an independent Node project with its own DB client and `fluent-ffmpeg`.
- **Pros:** Full deployment decoupling.
- **Cons:** Duplicates TypeORM schema/config definitions and depends on `fluent-ffmpeg` which is archived/unmaintained.

**Recommendation:** **Option A (Separate Docker Container Running NestJS Standalone Worker + Native `execFile`)** — Matches the C4 architecture diagram with true process isolation, reuses existing NestJS/TypeORM/Config modules cleanly, and avoids deprecated wrapper libraries.

**Decision:** A (Separate Docker Container Running NestJS Standalone Worker + Native `execFile`)

---

## TD-05: Video Lifecycle Status & Processing Failure Policy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Videos transition asynchronously from initial upload registration through background processing to ready or failed states. The state machine and retry policy must be deterministic, observable in PostgreSQL, and resilient to transient storage/worker failures.

**Options:**

### Option A: 4-State Lifecycle (`draft → processing → ready | failed`) with BullMQ Retries
- Enum `VideoStatus`: `draft`, `processing`, `ready`, `failed`.
  - `draft`: created on upload initiation (`POST /videos/uploads/initiate`).
  - `processing`: set atomically when multipart upload completes (`POST /videos/:id/uploads/complete`) and job is enqueued.
  - `ready`: set by worker after `ffprobe` metadata extraction and `ffmpeg` thumbnail upload succeed.
  - `failed`: set by worker when processing fails on the final BullMQ attempt (3 attempts, exponential backoff starting at 2s), persisting `processing_error` (sanitized message) on the `videos` table.
- **Pros:** Minimal, clear state machine directly matching project requirements. Distinguishes transient retries (stays `processing`) from terminal failures (`failed` with reason). Guards streaming/download to `ready` videos only.
- **Cons:** Does not distinguish "aborted draft" from "never-completed draft" (aborted uploads either delete the draft row or remain cleanable).

### Option B: 6-State Lifecycle (`draft → uploading → uploaded → processing → ready | failed`)
- Adds intermediate `uploading` and `uploaded` states.
- **Pros:** Finer observability during multipart upload.
- **Cons:** Extra state transitions with no distinct consumer behavior in Phase 03; `draft` already represents an initiated, incomplete upload.

**Recommendation:** **Option A (4-State Lifecycle: `draft → processing → ready | failed` with 3 BullMQ Retries)** — Cleanly models every required transition, prevents premature failure flags during transient retries, and keeps error diagnostics persisted in PostgreSQL.

**Decision:** A (4-State Lifecycle: `draft → processing → ready | failed` with 3 BullMQ Retries)

---

## TD-06: Unique Video URL Identifier Strategy

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a unique, URL-friendly public identifier (used in `/videos/:slug`, streaming, and download URLs) with zero conflicts across videos, independent of internal UUID primary keys.

**Options:**

### Option A: 11-Character URL-Safe Random Short ID (`crypto.randomBytes`) + DB UNIQUE Constraint + Savepoint Retry
- Generate an 11-character base62/URL-safe identifier (`[A-Za-z0-9_-]`, ~66 bits of entropy, YouTube-style) using Node's built-in `crypto.randomBytes`, enforced by a `UNIQUE` index on `videos.slug`. On unique constraint violation (`23505`), retry up to 5 times using the same collision-retry pattern established in `ChannelsService` (Phase 02).
- **Pros:** Zero external dependencies (avoids `nanoid` v5 ESM-only incompatibility with NestJS CommonJS build). Short, non-sequential, non-enumerable URLs. Virtually zero collision probability ($>10^{19}$ space) with guaranteed DB-level uniqueness.
- **Cons:** Not human-readable like title-based slugs (which change when titles are edited in Phase 04).

### Option B: Title-Derived Slug (`my-video-title-a1b2`)
- Slugify the video title and append a random suffix.
- **Pros:** Human-readable URLs.
- **Cons:** Title is editable in Phase 04 (stale URLs or broken links), requires sanitization/transliteration, and offers no benefit for a YouTube-like platform.

### Option C: Expose Raw UUID Primary Key
- Use `video.id` directly in URLs.
- **Pros:** Zero generation logic.
- **Cons:** Long 36-character URLs and tightly couples external URLs to internal DB primary keys.

**Recommendation:** **Option A (11-Character URL-Safe Random Short ID via Node `crypto` + DB UNIQUE Constraint)** — YouTube-style immutable URLs with zero CommonJS/ESM friction, zero extra dependencies, and DB-guaranteed uniqueness.

**Decision:** A (11-Character URL-Safe Random Short ID via Node `crypto` + DB UNIQUE Constraint)

---

## TD-07: Video Streaming & Download Delivery Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Clients must be able to stream videos progressively (seeking and partial playback without downloading the full file) and download the full video file on demand.

**Options:**

### Option A: API Streaming Proxy with HTTP `Range` (`206 Partial Content`) + S3 `GetObjectCommand` Range Forwarding
- `GET /videos/:slug/stream`: reads the `Range` header (e.g., `bytes=0-1048575`), validates the video is `ready`, issues `GetObjectCommand({ Bucket, Key, Range })` to MinIO/S3, and pipes the Node `Readable` stream directly to the HTTP response with `206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, and `Content-Type` (or `200 OK` if no `Range` header is sent).
- `GET /videos/:slug/download`: validates `ready`, streams from S3 with `Content-Disposition: attachment; filename="<sanitized-title>.<ext>"`.
- `GET /videos/:slug/thumbnail`: streams the generated thumbnail JPEG with `Content-Type: image/jpeg` and cache headers.
- **Pros:** Zero memory buffering (backpressured streams). Works seamlessly inside Docker networks without exposing internal MinIO hostnames. Enables centralized authorization checks (ready-only now, visibility/unlisted in Phase 04–05). Directly testable end-to-end with `supertest` verifying `206 Partial Content` and byte ranges.
- **Cons:** Video egress flows through the API process (acceptable for Phase 03/local and moderate scale; can be upgraded to CDN/signed URLs later without changing URL contracts).

### Option B: 302 Redirect to Presigned S3 URL
- API responds with `302 Found` pointing to a presigned MinIO/S3 `GetObject` URL.
- **Pros:** Offloads egress bandwidth from API directly to S3/MinIO.
- **Cons:** Exposes MinIO endpoint directly to clients (breaks when `minio:9000` is unreachable from host or requires dual-endpoint DNS setup); harder to enforce consistent headers/auth and test `206` range streaming through API e2e tests.

### Option C: HLS/DASH Adaptive Transcoding Pipeline
- Worker transcodes every uploaded video into multiple bitrates and `.m3u8`/`.ts` segments.
- **Pros:** Adaptive bitrate streaming for varying client networks.
- **Cons:** Massive CPU/storage/complexity increase outside Phase 03 scope (project plan specifies metadata extraction + thumbnail + progressive streaming, not multi-bitrate transcoding).

**Recommendation:** **Option A (API Streaming Proxy with HTTP `Range` / `206 Partial Content` + S3 Range Forwarding)** — Delivers true progressive streaming and seeking with zero buffering, clean download headers, centralized authorization, and reliable end-to-end testability in Docker.

**Decision:** A (API Streaming Proxy with HTTP `Range` / `206 Partial Content` + S3 Range Forwarding)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|----------------|--------|
| TD-01 | Backend | Message Queue Technology | Option A (BullMQ + Redis) | A (BullMQ + Redis) |
| TD-02 | Backend | Object Storage Bucket Layout & Client SDK | Option A (Single Bucket + AWS SDK v3) | A (Single Bucket + AWS SDK v3) |
| TD-03 | Cross-layer | Large Video Upload Strategy (up to 10GB) | Option A (S3 Multipart Presigned Part URLs) | A (S3 Multipart Presigned Part URLs) |
| TD-04 | Backend | Video Worker Architecture & Media Processing | Option A (Separate NestJS Worker Container + native `execFile`) | A (Separate NestJS Worker Container + native `execFile`) |
| TD-05 | Cross-layer | Video Lifecycle Status & Failure Policy | Option A (`draft → processing → ready \| failed` + 3 retries) | A (`draft → processing → ready \| failed` + 3 retries) |
| TD-06 | Cross-layer | Unique Video URL Identifier Strategy | Option A (11-char URL-safe `crypto` slug + UNIQUE retry) | A (11-char URL-safe `crypto` slug + UNIQUE retry) |
| TD-07 | Cross-layer | Video Streaming & Download Delivery Strategy | Option A (API HTTP Range 206 streaming + attachment download) | A (API HTTP Range 206 streaming + attachment download) |
