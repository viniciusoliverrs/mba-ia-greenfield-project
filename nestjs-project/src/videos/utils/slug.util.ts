import { randomBytes } from 'node:crypto';

const SLUG_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
export const VIDEO_SLUG_LENGTH = 11;

/**
 * Generates an 11-character cryptographically random URL-safe identifier
 * (64-char alphabet -> 66 bits of entropy, YouTube-style).
 */
export function generateVideoSlug(length = VIDEO_SLUG_LENGTH): string {
  const bytes = randomBytes(length);
  let slug = '';
  for (let i = 0; i < length; i++) {
    slug += SLUG_ALPHABET[bytes[i] & 63];
  }
  return slug;
}
