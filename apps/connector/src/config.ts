import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type ConnectorConfig = {
  serverUrl: string;
  deviceId: string;
  token: string;
  deviceName: string;
  allowedRoots: string[];
  createdAt: number;
};

export function configPath(): string {
  if (process.env.CODEX_REMOTE_CONFIG) {
    return path.resolve(process.env.CODEX_REMOTE_CONFIG);
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "codex-remote", "config.json");
}

export function pluginsStatePath(): string {
  return path.join(path.dirname(configPath()), "plugins.json");
}

export function pluginPackagesPath(): string {
  return path.join(path.dirname(configPath()), "plugin-packages");
}

export function messageSendersPath(): string {
  return path.join(path.dirname(configPath()), "message-senders.json");
}

export function normalizeServerUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Server URL must use http:// or https://");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function loadConfig(file = configPath()): ConnectorConfig {
  if (!existsSync(file)) {
    throw new Error(`Connector config not found at ${file}. Run connect first.`);
  }
  const parsed = JSON.parse(readFileSync(file, "utf8")) as ConnectorConfig;
  if (!parsed.serverUrl || !parsed.deviceId || !parsed.token) {
    throw new Error(`Connector config at ${file} is incomplete`);
  }
  if (!Array.isArray(parsed.allowedRoots) || parsed.allowedRoots.length === 0) {
    parsed.allowedRoots = [os.homedir()];
  }
  return parsed;
}

export function saveConfig(config: ConnectorConfig, file = configPath()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function normalizeAllowedRoots(values: string[]): string[] {
  const roots = values.length > 0 ? values : [os.homedir()];
  return roots.map((value) => {
    const absolute = path.resolve(value);
    if (!existsSync(absolute)) throw new Error(`Allowed root does not exist: ${absolute}`);
    return realpathSync.native(absolute);
  });
}

export function assertAllowedCwd(cwd: string, allowedRoots: string[]): string {
  const absolute = path.resolve(cwd);
  if (!existsSync(absolute)) throw new Error(`Working directory does not exist: ${absolute}`);
  const real = realpathSync.native(absolute);
  const allowed = allowedRoots.some((root) => {
    const relative = path.relative(root, real);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  if (!allowed) {
    throw new Error(
      `Working directory is outside configured allowed roots: ${real}`,
    );
  }
  return real;
}
