import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import storageConfig from '../config/storage.config';

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface StorageObjectStream {
  stream: Readable;
  contentType: string;
  contentLength: number;
  contentRange?: string;
}

export interface StorageObjectHead {
  contentLength: number;
  contentType: string;
}

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client;
  private readonly presignClient: S3Client;
  private readonly bucket: string;
  private readonly presignedUrlExpiresIn: number;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    this.bucket = config.bucket;
    this.presignedUrlExpiresIn = config.presignedUrlExpiresIn;

    const baseConfig = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    };

    this.client = new S3Client({
      ...baseConfig,
      endpoint: config.endpoint,
    });

    this.presignClient = new S3Client({
      ...baseConfig,
      endpoint: config.publicEndpoint,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  onModuleDestroy(): void {
    this.client.destroy();
    this.presignClient.destroy();
  }

  buildVideoKey(channelId: string, videoId: string, extension: string): string {
    const cleanExt = extension.replace(/^\./, '').toLowerCase() || 'mp4';
    return `videos/${channelId}/${videoId}/original.${cleanExt}`;
  }

  buildThumbnailKey(channelId: string, videoId: string): string {
    return `thumbnails/${channelId}/${videoId}/thumbnail.jpg`;
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error: unknown) {
      const err = error as {
        name?: string;
        $metadata?: { httpStatusCode?: number };
      };
      const statusCode = err?.$metadata?.httpStatusCode;
      if (
        statusCode === 404 ||
        err?.name === 'NotFound' ||
        err?.name === 'NoSuchBucket'
      ) {
        this.logger.log(`Creating S3 bucket "${this.bucket}"`);
        await this.client.send(
          new CreateBucketCommand({ Bucket: this.bucket }),
        );
        return;
      }
      throw error;
    }
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const response = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );

    if (!response.UploadId) {
      throw new Error('S3 CreateMultipartUpload did not return an UploadId');
    }

    return response.UploadId;
  }

  async getPresignedPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
  ): Promise<{ url: string; expiresIn: number }> {
    const command = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    });

    const url = await getSignedUrl(this.presignClient, command, {
      expiresIn: this.presignedUrlExpiresIn,
    });

    return { url, expiresIn: this.presignedUrlExpiresIn };
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<void> {
    const sortedParts = [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({
        PartNumber: part.partNumber,
        ETag: part.etag,
      }));

    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sortedParts,
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  async putObject(
    key: string,
    body: Buffer | Readable,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async headObject(key: string): Promise<StorageObjectHead> {
    const response = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );

    return {
      contentLength: response.ContentLength ?? 0,
      contentType: response.ContentType ?? 'application/octet-stream',
    };
  }

  async getObjectStream(
    key: string,
    range?: string,
  ): Promise<StorageObjectStream> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: range,
      }),
    );

    if (!response.Body) {
      throw new Error(`Empty response body for key "${key}"`);
    }

    const stream =
      response.Body instanceof Readable
        ? response.Body
        : Readable.fromWeb(
            response.Body.transformToWebStream() as Parameters<
              typeof Readable.fromWeb
            >[0],
          );

    return {
      stream,
      contentType: response.ContentType ?? 'application/octet-stream',
      contentLength: response.ContentLength ?? 0,
      contentRange: response.ContentRange,
    };
  }

  async downloadObjectToFile(
    key: string,
    destinationPath: string,
  ): Promise<void> {
    const { stream } = await this.getObjectStream(key);
    await pipeline(stream, createWriteStream(destinationPath));
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
