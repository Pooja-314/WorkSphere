import { z } from 'zod';

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set<string>([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/plain',
  'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export const taskAttachmentsParamsSchema = z.object({
  taskId: z.string().uuid('Invalid taskId'),
});

export const projectAttachmentsParamsSchema = z.object({
  projectId: z.string().uuid('Invalid projectId'),
});

export const attachmentIdParamsSchema = z.object({
  attachmentId: z.string().uuid('Invalid attachmentId'),
});

export const listAttachmentsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export type ListAttachmentsQuery = z.infer<typeof listAttachmentsQuerySchema>;

/**
 * Safe public DTO for attachment metadata.
 * Intentionally omits internal `storageKey`, bucket name, and storage endpoint.
 */
export interface AttachmentDto {
  id: string;
  organizationId: string;
  taskId: string;
  uploadedById: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

/**
 * HTTP headers cannot carry most scripts, so clients percent-encode the name.
 * A plain name that is not valid encoding ("100%.txt") is kept as sent.
 */
export function decodeFileNameHeader(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Strips path separators, traversal segments, quotes, and control characters
 * from user-supplied filenames. The result is used ONLY for display and
 * `Content-Disposition`, never for object storage keys.
 */
export function sanitizeFileName(raw: string): string {
  const baseName = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = baseName
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f"<>:|?*]/g, '')
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }
  return cleaned.slice(0, 255);
}

/**
 * Normalizes a Content-Type header (stripping parameters like `; charset=utf-8`).
 */
export function normalizeMimeType(rawHeader: string | undefined): string {
  if (!rawHeader) {
    return '';
  }
  return (rawHeader.split(';')[0] ?? '').trim().toLowerCase();
}

/**
 * Validates binary magic bytes / content signatures against the declared MIME
 * type to prevent disguised executable or mismatched uploads.
 */
export function matchesMimeMagicBytes(mimeType: string, body: Buffer): boolean {
  if (body.length === 0) {
    return false;
  }

  switch (mimeType) {
    case 'application/pdf':
      return body.length >= 5 && body.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'image/png':
      return (
        body.length >= 8 &&
        body[0] === 0x89 &&
        body[1] === 0x50 &&
        body[2] === 0x4e &&
        body[3] === 0x47 &&
        body[4] === 0x0d &&
        body[5] === 0x0a &&
        body[6] === 0x1a &&
        body[7] === 0x0a
      );
    case 'image/jpeg':
      return body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
    case 'image/webp':
      return (
        body.length >= 12 &&
        body.subarray(0, 4).toString('ascii') === 'RIFF' &&
        body.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return (
        body.length >= 4 &&
        body[0] === 0x50 &&
        body[1] === 0x4b &&
        body[2] === 0x03 &&
        body[3] === 0x04
      );
    case 'text/plain':
    case 'text/csv':
      return !body.includes(0x00);
    case 'application/json': {
      if (body.includes(0x00)) {
        return false;
      }
      try {
        JSON.parse(body.toString('utf8'));
        return true;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}
