import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ServerConfig = {
  host: string;
  port: number;
  dataDir: string;
  webDist: string;
  releasesDir: string;
  adminUsername: string;
  adminPassword: string;
  cookieSecure: boolean;
  trustProxy: string;
  allowedOrigins: string[];
  retentionDays: number;
  version: string;
  releaseControlEnabled: boolean;
};

const PACKAGE_VERSION = (() => {
  try {
    const file = fileURLToPath(new URL("../package.json", import.meta.url));
    return String(JSON.parse(readFileSync(file, "utf8")).version || "0.0.0");
  } catch {
    return "0.0.0";
  }
})();

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

export function loadConfig(): ServerConfig {
  const defaultWebDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  return {
    host: process.env.HOST || "0.0.0.0",
    port: numberFromEnv("PORT", 8787),
    dataDir: path.resolve(process.env.DATA_DIR || "./data"),
    webDist: path.resolve(process.env.WEB_DIST || defaultWebDist),
    releasesDir: path.resolve(
      process.env.RELEASES_DIR || fileURLToPath(new URL("../../web/public/releases/", import.meta.url)),
    ),
    adminUsername: process.env.ADMIN_USERNAME?.trim() || "admin",
    adminPassword: process.env.ADMIN_PASSWORD || "",
    cookieSecure: process.env.COOKIE_SECURE === "true",
    trustProxy: process.env.TRUST_PROXY || "127.0.0.1,::1",
    allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    retentionDays: numberFromEnv("RETENTION_DAYS", 7),
    version: PACKAGE_VERSION,
    releaseControlEnabled: process.env.RELEASE_CONTROL_ENABLED === "true",
  };
}
