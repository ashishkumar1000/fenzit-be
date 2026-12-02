import {
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ErrorCode } from '../enums/error-code.enum';
import { StorageService } from '../../storage/storage.service';

/**
 * One image contract for avatars and the organisation logo.
 *
 * The client uploads straight to R2 with a presigned PUT, so the backend's
 * only chance to check the file is after it lands. The confirm step therefore
 * re-checks three things and deletes the object on any refusal: the key's
 * prefix (ownership), R2's size/content-type metadata, and the first bytes of
 * the file itself. The magic-byte check is the one the client cannot spoof by
 * declaring `image/png` for a PDF.
 */

/** Largest image the backend accepts (2 MB). */
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** Presigned upload link lifetime — 15 minutes. */
export const IMAGE_UPLOAD_TTL_SECONDS = 15 * 60;

/** Presigned read link lifetime — 1 hour. A profile re-read mints a fresh one. */
export const IMAGE_READ_TTL_SECONDS = 60 * 60;

/** Allowed image types, and the file extension each one is stored under. */
export const IMAGE_MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
} as const;

export type ImageMimeType = keyof typeof IMAGE_MIME_TO_EXT;

/** How many leading bytes the magic-byte check reads. */
const HEAD_BYTES = 12;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

/** `png` or `jpg` when the bytes really are one, else null. */
export function sniffImage(bytes: Uint8Array): 'png' | 'jpg' | null {
  if (bytes.length >= PNG_SIGNATURE.length) {
    const isPng = PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
    if (isPng) return 'png';
  }
  if (
    bytes.length >= JPEG_SIGNATURE.length &&
    JPEG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  ) {
    return 'jpg';
  }
  return null;
}

/** The single plain-English refusal for a bad image. */
export function imageRefusal(
  label: 'Photo' | 'Logo',
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    error_code: ErrorCode.IMAGE_INVALID,
    message: `${label} must be a PNG or JPG, 2 MB or smaller`,
  });
}

/**
 * Verifies an uploaded image and returns nothing — it either passes or the
 * object is deleted and a shaped refusal is thrown. `keyPrefix` is the
 * caller's own namespace (`avatars/<userId>/`, `logos/<tenantId>/`), so one
 * person can never confirm another person's or company's upload.
 */
export async function confirmImageUpload(
  storage: StorageService,
  options: { key: string; keyPrefix: string; label: 'Photo' | 'Logo' },
): Promise<void> {
  const { key, keyPrefix, label } = options;
  if (!key.startsWith(keyPrefix)) {
    throw new ForbiddenException({
      error_code: ErrorCode.FORBIDDEN,
      message: 'Forbidden',
    });
  }

  // The extension decides the expected type, read from the one map that owns
  // that relationship. An unknown suffix is a refusal, not an assumption.
  const ext = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : '';
  const expectedType = (
    Object.entries(IMAGE_MIME_TO_EXT) as Array<[ImageMimeType, string]>
  ).find(([, knownExt]) => knownExt === ext)?.[0];
  if (expectedType === undefined) {
    await storage.deleteObject(key);
    throw imageRefusal(label);
  }
  const expectedExt = IMAGE_MIME_TO_EXT[expectedType];
  const meta = await storage.getObjectMeta(key);
  if (!meta) {
    throw new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: `${label} not found. Upload it first.`,
    });
  }
  if (
    meta.contentLength < 1 ||
    meta.contentLength > IMAGE_MAX_BYTES ||
    meta.contentType !== expectedType
  ) {
    await storage.deleteObject(key);
    throw imageRefusal(label);
  }

  const head = await storage.getObjectHead(key, HEAD_BYTES);
  if (head === null) {
    // Metadata already passed, so the object is there; a null here is a read
    // failure, not a bad file. Refuse without deleting what may be a good
    // upload — the client can try again.
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: `Could not check the ${label.toLowerCase()}. Try again.`,
    });
  }
  if (sniffImage(head) !== expectedExt) {
    await storage.deleteObject(key);
    throw imageRefusal(label);
  }
}
