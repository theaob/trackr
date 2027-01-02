/**
 * Pure attachment logic -- no filesystem or Prisma access, so it's testable
 * without a database. See attachmentStorage.ts for the filesystem side.
 */

export const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25MB

/**
 * MIME types safe to render inline (an <img> preview, a same-tab open).
 * Deliberately narrow: an uploader-supplied MIME type is otherwise untrusted,
 * so anything outside this list is always forced to download instead of
 * being handed to the browser to render (see the attachment download route).
 */
const INLINE_PREVIEW_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function isPreviewableImageMime(mimeType: string): boolean {
  return INLINE_PREVIEW_MIME_TYPES.has(mimeType.toLowerCase());
}

const MAX_FILE_NAME_LENGTH = 200;

/**
 * The display name shown to users and echoed back in the download filename.
 * Never used as a filesystem path segment (see attachmentStorage.ts), but
 * still stripped of path separators and control characters so it can't be
 * used to smuggle a path or corrupt a Content-Disposition header.
 */
export function sanitizeFileName(rawName: string): string {
  const stripped = rawName
    .replace(/[/\\]/g, "_")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  const name = stripped || "attachment";
  return name.length > MAX_FILE_NAME_LENGTH ? name.slice(0, MAX_FILE_NAME_LENGTH) : name;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unitIndex]}`;
}

const MIME_TO_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * Generates a clean timestamped filename for pasted clipboard images
 * that would otherwise be generically named "image.png" or "blob".
 */
export function generatePastedImageFileName(mimeType: string, date: Date = new Date()): string {
  const ext = MIME_TO_EXTENSION[mimeType.toLowerCase()] || "png";
  const pad = (n: number) => n.toString().padStart(2, "0");
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `pasted-image-${year}${month}${day}-${hours}${minutes}${seconds}.${ext}`;
}

/**
 * What kind of image these bytes are, going by how each format starts rather
 * than by what the sender calls it. Null for anything that can't be previewed.
 */
export function imageTypeOf(bytes: Uint8Array): string | null {
  const starts = (at: number, expected: string) => [...expected].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (starts(0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (starts(0, "\xff\xd8\xff")) return "image/jpeg";
  if (starts(0, "GIF87a") || starts(0, "GIF89a")) return "image/gif";
  if (starts(0, "RIFF") && starts(8, "WEBP")) return "image/webp";
  return null;
}

/** A file name ending the way its type does: "chart" becomes "chart.png", and "photo.jpeg" stays. */
export function imageFileName(name: string | undefined, mimeType: string): string {
  const extension = MIME_TO_EXTENSION[mimeType] ?? "png";
  const given = name?.trim() || "image";
  const matches = extension === "jpg" ? /\.jpe?g$/i : new RegExp(`\\.${extension}$`, "i");
  return matches.test(given) ? given : `${given}.${extension}`;
}
