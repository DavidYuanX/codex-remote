import type { SessionSummary } from "@codex-remote/protocol";

export function createId(): string {
  const cryptoObject = globalThis.crypto;
  if (typeof cryptoObject?.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof cryptoObject?.getRandomValues === "function") {
    cryptoObject.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function formatRelative(seconds: number): string {
  if (!seconds) return "未知时间";
  const diff = Math.max(0, Date.now() / 1000 - seconds);
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(seconds * 1000).toLocaleDateString();
}

export function formatClock(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .replace(/^v/i, "")
      .split(/[.-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function sessionTitle(session: SessionSummary | null): string {
  if (!session) return "会话";
  return session.name || session.preview?.split("\n")[0]?.slice(0, 90) || "未命名会话";
}

export function shortPath(value: string): string {
  if (!value) return "";
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.slice(-2).join("/") || value;
}

export function extractUserText(item: Record<string, unknown>): string {
  const content = Array.isArray(item.content) ? item.content : [];
  const texts: string[] = [];
  for (const entry of content) {
    if (entry && typeof entry === "object" && (entry as Record<string, unknown>).type === "text") {
      texts.push(String((entry as Record<string, unknown>).text || ""));
    }
  }
  return texts.join("\n");
}

export type UserImage = {
  path: string;
  name: string;
  mediaType: string;
};

export function extractUserImages(item: Record<string, unknown>): UserImage[] {
  const content = Array.isArray(item.content) ? item.content : [];
  const images: UserImage[] = [];
  for (const entry of content) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    if ((value.type !== "localImage" && value.type !== "image") || !value.path) continue;
    const imagePath = String(value.path);
    images.push({
      path: imagePath,
      name: String(value.name || imagePath.replace(/\\/g, "/").split("/").pop() || "图片"),
      mediaType: String(value.mediaType || "image/png"),
    });
  }
  return images;
}

export function isActiveSession(session: SessionSummary | null | undefined): boolean {
  return session?.status?.type === "active";
}

export function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}
