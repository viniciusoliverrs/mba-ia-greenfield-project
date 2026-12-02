---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-02T17:11:00-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-05-12T12:23:19-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-05-12T12:21:12-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-05-12T13:36:17-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de título/descrição/categoria/thumbnail customizada, visibilidade público/unlisted, publicação de rascunho, painel de canal (Fase 04), player frontend e sugestões (Fase 05), likes/comentários/inscrições (Fase 06).

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — fora do escopo da Fase 03 (interface de upload e player nas Fases 04–05).

**Sequencing notes:** Depends on Fase 01 (configuração base, PostgreSQL, Joi env validation) e Fase 02 (autenticação JWT global, `User` e `Channel` 1:1, filtro de exceções de domínio, Swagger/OpenAPI).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | `@nestjs/bullmq@^12.0.2`, `bullmq@^6.7.10` |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Object Storage Bucket Layout & Client SDK | decided | A (Single Bucket + AWS SDK v3) | `@aws-sdk/client-s3@^3.1184.0`, `@aws-sdk/s3-request-presigner@^3.1184.0` |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Cross-layer | Large Video Upload Strategy (up to 10GB) | decided | A (S3 Multipart Presigned Part URLs) | `@aws-sdk/client-s3@^3.1184.0`, `@aws-sdk/s3-request-presigner@^3.1184.0` |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Video Worker Architecture & Media Processing | decided | A (Separate NestJS Worker Container + native `execFile`) | — (Node `child_process` + container `ffmpeg`) |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Cross-layer | Video Lifecycle Status & Failure Policy | decided | A (`draft → processing → ready \| failed` + 3 retries) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Cross-layer | Unique Video URL Identifier Strategy | decided | A (11-char URL-safe `crypto` slug + UNIQUE retry) | — (Node `crypto`) |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Cross-layer | Video Streaming & Download Delivery Strategy | decided | A (API HTTP Range 206 streaming + attachment download) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-03 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-03, phase-03-videos/TD-05 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-05 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-04, phase-03-videos/TD-02 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07 |

## Inherited Constraints

- **Phase 01 (`phase-01-configuracao-base`):** `@nestjs/config` with `registerAs()` namespaced configs, Joi env validation (`src/config/env.validation.ts`), TypeORM migrations (`synchronize: false`), Docker Compose service-name networking (never `localhost`).
- **Phase 02 (`phase-02-auth`):** Global `JwtAuthGuard` (all routes protected unless `@Public()`), `@CurrentUser()` / `req.user` (`{ sub, email }`), `Channel` 1:1 with `User` (`channels.user_id`), `DomainException` + `DomainExceptionFilter` returning `{ statusCode, error, message }`, `ValidationPipe` (`whitelist: true, forbidNonWhitelisted: true, transform: true`), Swagger/OpenAPI export (`openapi.json`).
