/**
 * Upload request size limits and bounded body readers for /api/upload.
 *
 * The route must reject oversized bodies before parsing multipart/JSON bodies
 * so a large request cannot exhaust server memory. The helpers here are the
 * single source of truth for both the early content-length check and the
 * streaming cap used when content-length is absent.
 */

/** Maximum invoice PDF size accepted by the upload route (10 MiB). */
export const MAX_INVOICE_PDF_BYTES = 10 * 1024 * 1024;

/** Allowance for multipart boundaries, headers, and the walletAddress field. */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** Maximum multipart request body accepted by the upload route. */
export const MAX_MULTIPART_BODY_BYTES =
  MAX_INVOICE_PDF_BYTES + MULTIPART_OVERHEAD_BYTES;

/** Maximum JSON metadata request body accepted by the upload route (1 MiB). */
export const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;

export const UPLOAD_ERROR_CODES = {
  PAYLOAD_TOO_LARGE: "UPLOAD_PAYLOAD_TOO_LARGE",
  INVALID_JSON: "UPLOAD_INVALID_JSON",
  INVALID_MULTIPART: "UPLOAD_INVALID_MULTIPART",
} as const;

export type UploadErrorCode =
  (typeof UPLOAD_ERROR_CODES)[keyof typeof UPLOAD_ERROR_CODES];

export class UploadPayloadTooLargeError extends Error {
  readonly code = UPLOAD_ERROR_CODES.PAYLOAD_TOO_LARGE;
  readonly status = 413;
  readonly limitBytes: number;
  readonly receivedBytes: number | null;

  constructor(limitBytes: number, receivedBytes: number | null = null) {
    super(`Upload exceeds the ${limitBytes} byte limit`);
    this.name = "UploadPayloadTooLargeError";
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
  }
}

export function isUploadPayloadTooLargeError(
  error: unknown,
): error is UploadPayloadTooLargeError {
  return (
    error instanceof UploadPayloadTooLargeError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code ===
        UPLOAD_ERROR_CODES.PAYLOAD_TOO_LARGE)
  );
}

/**
 * Parse the Content-Length header. Returns null when it is absent or malformed
 * so callers fall back to the bounded streaming reader.
 */
export function parseContentLength(request: {
  headers: Headers;
}): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * Reject early when Content-Length is present and above the configured cap.
 */
export function assertContentLengthWithinLimit(
  request: { headers: Headers },
  maxBytes: number,
): void {
  const contentLength = parseContentLength(request);
  if (contentLength !== null && contentLength > maxBytes) {
    throw new UploadPayloadTooLargeError(maxBytes, contentLength);
  }
}

/**
 * Read the request body while enforcing a hard byte cap.
 *
 * Used when Content-Length is absent (or for defence in depth) so the body is
 * never buffered past maxBytes. Throws UploadPayloadTooLargeError as soon as
 * the cap is crossed.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<ArrayBuffer> {
  assertContentLengthWithinLimit(request, maxBytes);

  const body = request.body;
  if (!body) return new ArrayBuffer(0);

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed; the cap violation still stands.
        }
        throw new UploadPayloadTooLargeError(maxBytes, total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}
