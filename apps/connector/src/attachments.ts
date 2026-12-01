import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { MessageAttachment, UploadedAttachment } from "@codex-remote/protocol";
import { ConnectorError } from "./errors.js";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function hasExpectedSignature(buffer: Buffer, mediaType: string): boolean {
  if (mediaType === "image/png") {
    return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mediaType === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mediaType === "image/gif") {
    const signature = buffer.subarray(0, 6).toString("ascii");
    return signature === "GIF87a" || signature === "GIF89a";
  }
  if (mediaType === "image/webp") {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function safeFilename(name: string, mediaType: string): string {
  const extension = MIME_EXTENSIONS[mediaType];
  const base = path
    .basename(name)
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  const preferred = base || `image${extension}`;
  return path.extname(preferred).toLowerCase() === extension
    ? preferred
    : `${path.basename(preferred, path.extname(preferred)) || "image"}${extension}`;
}

export class AttachmentStore {
  constructor(readonly root = path.join(os.homedir(), ".codex-remote", "attachments")) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  save(input: { name: string; mediaType: string; dataBase64: string }): MessageAttachment {
    const extension = MIME_EXTENSIONS[input.mediaType];
    if (!extension) {
      throw new ConnectorError("BAD_REQUEST", `Unsupported image type: ${input.mediaType}`);
    }
    const buffer = Buffer.from(input.dataBase64, "base64");
    if (buffer.length === 0) {
      throw new ConnectorError("BAD_REQUEST", "The uploaded image is empty");
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new ConnectorError("BAD_REQUEST", "Images must be 10 MB or smaller");
    }
    if (!hasExpectedSignature(buffer, input.mediaType)) {
      throw new ConnectorError("BAD_REQUEST", "The uploaded file is not a valid image");
    }

    const directory = path.join(this.root, randomUUID());
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const name = safeFilename(input.name, input.mediaType);
    const filePath = path.join(directory, name);
    writeFileSync(filePath, buffer, { mode: 0o600 });
    return {
      path: filePath,
      name,
      mediaType: input.mediaType,
      size: buffer.length,
    };
  }

  resolve(filePath: string): string {
    const resolved = path.resolve(filePath);
    const relative = path.relative(path.resolve(this.root), resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ConnectorError("FORBIDDEN", "Attachment path is outside the attachment store");
    }
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      throw new ConnectorError("NOT_FOUND", "Attachment not found");
    }
    return resolved;
  }

  read(filePath: string): UploadedAttachment {
    const resolved = this.resolve(filePath);
    const size = statSync(resolved).size;
    if (size > MAX_IMAGE_BYTES) {
      throw new ConnectorError("BAD_REQUEST", "Attachment is too large to read");
    }
    const mediaType = MIME_BY_EXTENSION[path.extname(resolved).toLowerCase()];
    if (!mediaType) {
      throw new ConnectorError("BAD_REQUEST", "Attachment is not a supported image");
    }
    return {
      path: resolved,
      name: path.basename(resolved),
      mediaType,
      size,
      dataBase64: readFileSync(resolved).toString("base64"),
    };
  }
}
