import type { MessageAttachment } from "@codex-remote/protocol";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 6;

const UPLOAD_TARGET_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2048;
const JPEG_QUALITIES = [0.86, 0.74, 0.62, 0.5];

export type SupportedImageType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set<SupportedImageType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export type ComposerImage = MessageAttachment & {
  localId: string;
  previewUrl: string;
  status: "uploading" | "ready" | "error";
  error?: string;
};

export type PreparedImage = {
  file: File;
  mediaType: SupportedImageType;
  converted: boolean;
};

export function normalizedImageType(file: File): SupportedImageType | null {
  const declaredType = file.type.toLowerCase();
  if (declaredType === "image/jpg" || declaredType === "image/pjpeg") return "image/jpeg";
  if (SUPPORTED_IMAGE_TYPES.has(declaredType)) {
    return declaredType as SupportedImageType;
  }
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  if (extension === "gif") return "image/gif";
  return null;
}

function isImageCandidate(file: File): boolean {
  return file.type.startsWith("image/") || /\.(?:heic|heif)$/i.test(file.name);
}

function jpegName(file: File): string {
  const name = file.name.trim() || "image";
  const base = name.replace(/\.[^./\\]+$/, "").trim() || "image";
  return `${base}.jpg`;
}

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
};

async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          release: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Safari can expose createImageBitmap but fail to decode HEIC through it.
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const fail = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Image decode failed"));
    };
    image.decoding = "async";
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) {
        URL.revokeObjectURL(url);
        reject(new Error("Image has no dimensions"));
        return;
      }
      resolve({
        source: image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        release: () => URL.revokeObjectURL(url),
      });
    };
    image.onerror = fail;
    image.src = url;
  });
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Image encoding failed"));
      },
      "image/jpeg",
      quality,
    );
  });
}

async function compressToJpeg(image: DecodedImage): Promise<Blob> {
  let width = image.width;
  let height = image.height;
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));

  for (let resizeAttempt = 0; resizeAttempt < 5; resizeAttempt += 1) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.fillStyle = "#0b0b0d";
    context.fillRect(0, 0, width, height);
    context.drawImage(image.source, 0, 0, width, height);

    for (const quality of JPEG_QUALITIES) {
      const blob = await canvasToJpeg(canvas, quality);
      if (blob.size <= UPLOAD_TARGET_BYTES) return blob;
    }

    width = Math.max(1, Math.round(width * 0.78));
    height = Math.max(1, Math.round(height * 0.78));
  }

  throw new Error("Image is too large after compression");
}

export async function prepareImageForUpload(file: File): Promise<PreparedImage> {
  if (file.size === 0) throw new Error("图片文件为空，请重新选择。");

  const mediaType = normalizedImageType(file);
  if (mediaType && file.size <= UPLOAD_TARGET_BYTES) {
    return { file, mediaType, converted: false };
  }
  if (mediaType === "image/gif") {
    throw new Error("GIF 图片不能超过 4 MB，请换一张或压缩后再上传。");
  }
  if (!isImageCandidate(file)) {
    throw new Error("仅支持 PNG、JPEG、WebP、GIF、HEIC 和 HEIF 图片。");
  }

  let image: DecodedImage | null = null;
  try {
    image = await decodeImage(file);
    const blob = await compressToJpeg(image);
    return {
      file: new File([blob], jpegName(file), {
        type: "image/jpeg",
        lastModified: file.lastModified,
      }),
      mediaType: "image/jpeg",
      converted: true,
    };
  } catch {
    throw new Error("图片处理失败，请换一张或重新截屏后上传。");
  } finally {
    image?.release();
  }
}

export function imageFileName(file: File, mediaType: string): string {
  const name = file.name.trim();
  if (name) return name;
  const extension = mediaType === "image/jpeg" ? "jpg" : mediaType.slice(6);
  return `pasted-image.${extension}`;
}

export function clipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files).filter(isImageCandidate);
  if (files.length > 0) return files;
  return Array.from(data.items)
    .filter(
      (item) =>
        item.kind === "file" &&
        (item.type.startsWith("image/") || /\.(?:heic|heif)$/i.test(item.type)),
    )
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const separator = result.indexOf(",");
      if (separator < 0) {
        reject(new Error("图片读取失败，请重新选择。"));
        return;
      }
      resolve(result.slice(separator + 1));
    };
    reader.onerror = () => reject(new Error("图片读取失败，请重新选择。"));
    reader.onabort = () => reject(new Error("图片读取已取消，请重新选择。"));
    reader.readAsDataURL(file);
  });
}
