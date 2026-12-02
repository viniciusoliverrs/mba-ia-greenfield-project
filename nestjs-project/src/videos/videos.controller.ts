import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { GetPartUrlDto } from './dto/get-part-url.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  PartUrlResponseDto,
  VideoResponseDto,
} from './dto/video-response.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post('uploads/initiate')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Initiate multipart video upload',
    description:
      'Pre-registers a video in draft status with a unique slug and starts an S3/MinIO multipart upload session (supports up to 10GB).',
  })
  @ApiResponse({ status: 201, type: InitiateUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, unsupported format, or file exceeds 10GB',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/part-url')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Generate presigned URL for a multipart upload part',
    description:
      'Returns a short-lived presigned PUT URL so the client uploads chunks directly to object storage without passing binary data through the API.',
  })
  @ApiResponse({ status: 200, type: PartUrlResponseDto })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadPartUrl(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GetPartUrlDto,
  ): Promise<PartUrlResponseDto> {
    return this.videosService.getUploadPartUrl(user.sub, id, dto);
  }

  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Complete multipart video upload',
    description:
      'Finalizes the S3/MinIO multipart upload, updates status to processing, and enqueues the background FFmpeg processing job.',
  })
  @ApiResponse({ status: 200, type: CompleteUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Invalid parts or S3 multipart completion failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    return this.videosService.completeUpload(user.sub, id, dto);
  }

  @Post(':id/uploads/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Abort an in-progress multipart upload',
    description:
      'Aborts the S3/MinIO multipart upload and removes the draft video record.',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted' })
  @ApiResponse({
    status: 403,
    description: 'Caller does not own this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Public()
  @Get(':slug')
  @ApiOperation({
    summary: 'Get video details by unique slug',
    description:
      'Returns video metadata, processing status, duration, technical metadata, and streaming/download/thumbnail URLs.',
  })
  @ApiResponse({ status: 200, type: VideoResponseDto })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getBySlug(@Param('slug') slug: string): Promise<VideoResponseDto> {
    return this.videosService.getVideoBySlug(slug);
  }

  @Public()
  @Get(':slug/stream')
  @ApiOperation({
    summary: 'Stream video progressively (HTTP Range / 206 Partial Content)',
    description:
      'Streams video bytes from object storage without requiring a full download. Supports standard HTTP Range requests.',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description: 'Byte range header, e.g. bytes=0-1048575',
  })
  @ApiResponse({ status: 200, description: 'Full video stream' })
  @ApiResponse({
    status: 206,
    description: 'Partial content byte-range stream',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for streaming',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 416,
    description: 'Requested byte range is not satisfiable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async streamVideo(
    @Param('slug') slug: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoStream(slug, rangeHeader);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.contentLength));

    if (result.isPartial) {
      res.setHeader(
        'Content-Range',
        `bytes ${result.start}-${result.end}/${result.totalSize}`,
      );
      res.status(HttpStatus.PARTIAL_CONTENT);
    } else {
      res.status(HttpStatus.OK);
    }

    result.stream.pipe(res);
  }

  @Public()
  @Get(':slug/download')
  @ApiOperation({
    summary: 'Download video file',
    description:
      'Streams the full video file with Content-Disposition: attachment.',
  })
  @ApiResponse({ status: 200, description: 'Video binary attachment stream' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready for download',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async downloadVideo(
    @Param('slug') slug: string,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoDownload(slug);

    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.contentLength));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${result.filename}"`,
    );
    res.status(HttpStatus.OK);

    result.stream.pipe(res);
  }

  @Public()
  @Get(':slug/thumbnail')
  @ApiOperation({
    summary: 'Get generated video thumbnail',
    description: 'Streams the automatically generated JPEG thumbnail.',
  })
  @ApiResponse({ status: 200, description: 'JPEG thumbnail image' })
  @ApiResponse({
    status: 404,
    description: 'Video or thumbnail not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getThumbnail(
    @Param('slug') slug: string,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getVideoThumbnail(slug);

    res.setHeader('Content-Type', result.contentType);
    if (result.contentLength > 0) {
      res.setHeader('Content-Length', String(result.contentLength));
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(HttpStatus.OK);

    result.stream.pipe(res);
  }
}
