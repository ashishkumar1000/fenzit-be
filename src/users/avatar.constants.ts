/** Largest profile photo the backend accepts (2 MB). */
export {
  IMAGE_MAX_BYTES as AVATAR_MAX_BYTES,
  IMAGE_UPLOAD_TTL_SECONDS as AVATAR_UPLOAD_TTL_SECONDS,
  IMAGE_READ_TTL_SECONDS as AVATAR_READ_TTL_SECONDS,
  IMAGE_MIME_TO_EXT as AVATAR_MIME_TO_EXT,
} from '../common/uploads/image-upload';
export type { ImageMimeType as AvatarMimeType } from '../common/uploads/image-upload';
