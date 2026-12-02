import { DomainException } from './domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoOwnershipException extends DomainException {
  constructor() {
    super(
      'VIDEO_FORBIDDEN',
      403,
      'You do not have permission to manage this video',
    );
  }
}

export class InvalidVideoStatusException extends DomainException {
  constructor(
    message = 'Operation is not allowed for the current video status',
  ) {
    super('INVALID_VIDEO_STATUS', 409, message);
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super(
      'VIDEO_NOT_READY',
      409,
      'Video is not ready for playback or download',
    );
  }
}

export class UnsupportedVideoFormatException extends DomainException {
  constructor(mimeType: string) {
    super(
      'UNSUPPORTED_VIDEO_FORMAT',
      400,
      `Unsupported video MIME type: ${mimeType}`,
    );
  }
}

export class VideoFileTooLargeException extends DomainException {
  constructor(maxBytes: number) {
    super(
      'VIDEO_FILE_TOO_LARGE',
      400,
      `File size exceeds the maximum allowed limit of ${maxBytes} bytes`,
    );
  }
}

export class InvalidRangeException extends DomainException {
  constructor() {
    super('INVALID_RANGE', 416, 'Requested byte range is not satisfiable');
  }
}

export class UploadCompletionFailedException extends DomainException {
  constructor(reason?: string) {
    super(
      'UPLOAD_COMPLETION_FAILED',
      400,
      reason
        ? `Failed to complete multipart upload: ${reason}`
        : 'Failed to complete multipart upload',
    );
  }
}
