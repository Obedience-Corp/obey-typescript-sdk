import { open, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const MAX_SEND_BYTES = 6 * 1024 * 1024;
const MAX_INLINE_FILE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PDF_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SEND_FILES = 8;

/** Attachment problem; the client reports it as invalid_input. */
export class AttachmentError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AttachmentError";
  }
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function inspect(path: string): Promise<number> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new AttachmentError("attachment is not a regular file");
    }
    if (info.size > MAX_PDF_FILE_BYTES) {
      throw new AttachmentError("attachment exceeds 20 MiB upload limit");
    }
    const header = new Uint8Array(8);
    const { bytesRead } = await file.read(header, 0, 8, 0);
    let limit = MAX_IMAGE_FILE_BYTES;
    if (bytesRead >= 8 && PNG.every((b, i) => header[i] === b)) {
      // PNG
    } else if (bytesRead >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      // JPEG
    } else if (bytesRead >= 4 && Buffer.from(header.subarray(0, 4)).toString("latin1") === "%PDF") {
      limit = MAX_PDF_FILE_BYTES;
    } else {
      throw new AttachmentError("attachment must be PNG, JPEG or PDF");
    }
    if (info.size > limit) {
      throw new AttachmentError("attachment exceeds MIME-specific upload limit");
    }
    return info.size;
  } finally {
    await file.close();
  }
}

/**
 * Go validateSendFiles: the prompt and inline attachments fit the daemon's 6 MiB limit, at
 * most 8 attachments, each a PNG, JPEG or PDF regular file within its upload limit. Relative
 * paths resolve against the client's working directory. Checks `signal` between files.
 */
export async function validateSendFiles(
  prompt: string,
  files: readonly string[],
  cwd: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  if (promptBytes > MAX_SEND_BYTES) {
    throw new AttachmentError("text exceeds 6 MiB daemon limit");
  }
  if (files.length > MAX_SEND_FILES) {
    throw new AttachmentError("at most 8 attachments are supported");
  }
  let combined = promptBytes;
  for (const path of files) {
    signal?.throwIfAborted();
    const resolved = !isAbsolute(path) && cwd !== undefined && cwd !== "" ? join(cwd, path) : path;
    let size: number;
    try {
      const info = await stat(resolved);
      if (!info.isFile()) {
        throw new AttachmentError(`attachment ${JSON.stringify(path)} is not a regular file`);
      }
      signal?.throwIfAborted();
      size = await inspect(resolved);
    } catch (cause) {
      if (cause instanceof AttachmentError || signal?.aborted === true) {
        throw cause;
      }
      throw new AttachmentError(`validate attachment ${JSON.stringify(path)}`, cause);
    }
    if (size <= MAX_INLINE_FILE_BYTES) {
      combined += size;
    }
    if (combined > MAX_SEND_BYTES) {
      throw new AttachmentError("text and inline attachments exceed 6 MiB daemon limit");
    }
  }
  signal?.throwIfAborted();
}
