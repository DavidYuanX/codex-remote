import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginCatalogEntry, PluginManifest } from "@codex-remote/protocol";
import { assertAllowedCwd, pluginPackagesPath, pluginsStatePath } from "../config.js";
import { ConnectorError } from "../errors.js";
import type { ConnectorPlugin, PluginActor, PluginContext } from "./types.js";

type InstalledPluginState = {
  version: string;
  installedAt: number;
};

type PluginState = {
  version: 2;
  installed: Record<string, InstalledPluginState>;
};

export type PluginPackageFile = {
  path: string;
  sha256: string;
  url: string;
};

export type PluginPackageDescriptor = PluginManifest & {
  entry: string;
  files: PluginPackageFile[];
};

export type PluginPackageIndex = {
  schemaVersion: 1;
  plugins: PluginPackageDescriptor[];
};

type PluginManagerOptions = {
  serverUrl?: string;
  connectorVersion?: string;
  catalogLoader?: () => Promise<PluginPackageIndex>;
  fileLoader?: (url: string) => Promise<Uint8Array>;
  stateFile?: string;
  packagesRoot?: string;
};

type PluginModule = {
  createPlugin?: (context: PluginContext) => ConnectorPlugin;
  manifest?: PluginManifest;
};

function normalizeInstalled(value: unknown): Record<string, InstalledPluginState> {
  if (Array.isArray(value)) {
    return Object.fromEntries(
      value
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        .map((entry) => [entry, { version: "unknown", installedAt: 0 }]),
    );
  }
  if (!value || typeof value !== "object") return {};
  const result: Record<string, InstalledPluginState> = {};
  for (const [id, record] of Object.entries(value as Record<string, unknown>)) {
    if (!record || typeof record !== "object") continue;
    const version = String((record as Record<string, unknown>).version || "");
    if (!version) continue;
    result[id] = {
      version,
      installedAt: Number((record as Record<string, unknown>).installedAt || 0),
    };
  }
  return result;
}

function versionParts(value: string): number[] {
  return value
    .replace(/^v/i, "")
    .split(/[.-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export class PluginManager {
  private readonly stateFile: string;
  private readonly packagesRoot: string;
  private readonly catalogUrl: string | null;
  private readonly connectorVersion: string;
  private readonly catalogLoader?: () => Promise<PluginPackageIndex>;
  private readonly fileLoader: (url: string) => Promise<Uint8Array>;
  private readonly pluginCache = new Map<string, Promise<ConnectorPlugin>>();
  private readonly activePlugins = new Map<string, ConnectorPlugin>();
  private installed: Record<string, InstalledPluginState>;

  constructor(
    private readonly context: PluginContext,
    options: PluginManagerOptions = {},
  ) {
    this.stateFile = options.stateFile || pluginsStatePath();
    this.packagesRoot = options.packagesRoot || pluginPackagesPath();
    this.connectorVersion = options.connectorVersion || "0.0.0";
    this.catalogUrl = options.serverUrl
      ? new URL("/plugin-packages/index.json", options.serverUrl).toString()
      : null;
    this.catalogLoader = options.catalogLoader;
    this.fileLoader = options.fileLoader || (async (url) => {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`Plugin package download failed: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
    this.installed = this.loadInstalled();
  }

  async startAll(): Promise<void> {
    for (const [pluginId, state] of Object.entries(this.installed)) {
      try {
        await this.startPlugin(pluginId, state.version);
      } catch (error) {
        console.error(`[connector] plugin start failed: ${pluginId}: ${String(error)}`);
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const pluginId of [...this.activePlugins.keys()].reverse()) {
      try {
        await this.stopPlugin(pluginId);
      } catch (error) {
        console.error(`[connector] plugin stop failed: ${pluginId}: ${String(error)}`);
      }
    }
  }

  async list(): Promise<PluginCatalogEntry[]> {
    try {
      const index = await this.loadCatalog();
      return index.plugins.map((plugin) => this.catalogEntry(plugin));
    } catch {
      return this.installedEntries();
    }
  }

  async install(pluginId: string): Promise<PluginCatalogEntry> {
    const index = await this.loadCatalog();
    const plugin = index.plugins.find((entry) => entry.id === pluginId);
    if (!plugin) throw new ConnectorError("NOT_FOUND", `Unknown plugin: ${pluginId}`);
    const compatibility = this.compatibility(plugin);
    if (!compatibility.compatible) {
      throw new ConnectorError("BAD_REQUEST", compatibility.reason || "Plugin is not compatible");
    }
    if (!this.requirementsMet(plugin)) {
      throw new ConnectorError("BAD_REQUEST", "Plugin requirements are not available on this connector");
    }

    const target = this.packageDir(plugin.id, plugin.version);
    mkdirSync(this.packagesRoot, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(path.join(this.packagesRoot, ".install-"));
    try {
      for (const file of plugin.files) {
        const relative = path.normalize(file.path).replace(/^(\.\.(\/|\\|$))+/, "");
        const destination = path.resolve(temporary, relative);
        if (!destination.startsWith(`${temporary}${path.sep}`)) {
          throw new ConnectorError("BAD_REQUEST", `Invalid plugin file path: ${file.path}`);
        }
        const url = new URL(file.url, this.catalogUrl || undefined).toString();
        const contents = await this.fileLoader(url);
        const hash = createHash("sha256").update(contents).digest("hex");
        if (hash !== file.sha256) {
          throw new ConnectorError("BAD_REQUEST", `Plugin file checksum mismatch: ${file.path}`);
        }
        mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        writeFileSync(destination, contents, { mode: 0o600 });
      }
      writeFileSync(
        path.join(temporary, "plugin.json"),
        `${JSON.stringify(plugin, null, 2)}\n`,
        { mode: 0o600 },
      );
      rmSync(target, { recursive: true, force: true });
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw error;
    }

    this.installed[plugin.id] = { version: plugin.version, installedAt: Date.now() };
    this.saveInstalled();
    await this.stopPlugin(plugin.id);
    this.clearPluginCache(plugin.id);
    try {
      await this.startPlugin(plugin.id, plugin.version);
    } catch (error) {
      console.error(`[connector] plugin start after install failed: ${plugin.id}: ${String(error)}`);
    }
    return this.catalogEntry(plugin);
  }

  async uninstall(pluginId: string): Promise<PluginCatalogEntry> {
    await this.stopPlugin(pluginId);
    delete this.installed[pluginId];
    this.clearPluginCache(pluginId);
    this.saveInstalled();
    return {
      id: pluginId,
      name: pluginId,
      version: "0.0.0",
      description: "",
      actions: [],
      available: false,
      installed: false,
    };
  }

  async invoke(
    pluginId: string,
    action: string,
    input: Record<string, unknown>,
    actor: PluginActor,
  ): Promise<unknown> {
    const installed = this.installed[pluginId];
    if (!installed) throw new ConnectorError("FORBIDDEN", `Plugin is not installed: ${pluginId}`);
    const plugin = await this.loadPlugin(pluginId, installed.version);
    if (!plugin.isAvailable()) {
      throw new ConnectorError("NOT_FOUND", `Plugin is unavailable on this connector: ${pluginId}`);
    }
    if (!plugin.manifest.actions.some((entry) => entry.id === action)) {
      throw new ConnectorError("NOT_FOUND", `Unknown plugin action: ${pluginId}/${action}`);
    }
    try {
      return await plugin.invoke(action, input, actor);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && "message" in error) {
        throw new ConnectorError(
          String((error as Record<string, unknown>).code) as any,
          String((error as Record<string, unknown>).message),
        );
      }
      throw error;
    }
  }

  private async startPlugin(pluginId: string, version: string): Promise<void> {
    if (this.activePlugins.has(pluginId)) return;
    const plugin = await this.loadPlugin(pluginId, version);
    if (!plugin.isAvailable()) return;
    try {
      await plugin.start?.();
      this.activePlugins.set(pluginId, plugin);
    } catch (error) {
      await plugin.stop?.().catch(() => {});
      throw error;
    }
  }

  private async stopPlugin(pluginId: string): Promise<void> {
    const plugin = this.activePlugins.get(pluginId);
    if (!plugin) return;
    this.activePlugins.delete(pluginId);
    await plugin.stop?.();
  }

  private clearPluginCache(pluginId: string): void {
    for (const key of this.pluginCache.keys()) {
      if (key.startsWith(`${pluginId}@`)) this.pluginCache.delete(key);
    }
  }

  private async loadCatalog(): Promise<PluginPackageIndex> {
    if (this.catalogLoader) return this.catalogLoader();
    if (!this.catalogUrl) throw new Error("Plugin catalog is unavailable");
    const response = await fetch(this.catalogUrl, { cache: "no-store" });
    if (!response.ok) throw new Error(`Plugin catalog failed: HTTP ${response.status}`);
    return (await response.json()) as PluginPackageIndex;
  }

  private catalogEntry(plugin: PluginPackageDescriptor): PluginCatalogEntry {
    const state = this.installed[plugin.id];
    const installed = Boolean(state && existsSync(this.packageDir(plugin.id, state.version)));
    const compatibility = this.compatibility(plugin);
    const requirements = this.requirementsMet(plugin);
    return {
      ...plugin,
      available: compatibility.compatible && requirements,
      installed,
      installedVersion: state?.version || null,
      updateAvailable: Boolean(installed && state && compareVersions(plugin.version, state.version) > 0),
      compatible: compatibility.compatible,
      reason: compatibility.compatible
        ? requirements
          ? null
          : "当前工作区缺少插件依赖"
        : compatibility.reason,
    };
  }

  private installedEntries(): PluginCatalogEntry[] {
    return Object.entries(this.installed).flatMap(([id, state]) => {
      const file = path.join(this.packageDir(id, state.version), "plugin.json");
      if (!existsSync(file)) return [];
      try {
        const manifest = JSON.parse(readFileSync(file, "utf8")) as PluginPackageDescriptor;
        return [this.catalogEntry(manifest)];
      } catch {
        return [];
      }
    });
  }

  private compatibility(plugin: PluginManifest): { compatible: boolean; reason: string | null } {
    if (!plugin.minConnectorVersion) return { compatible: true, reason: null };
    if (compareVersions(this.connectorVersion, plugin.minConnectorVersion) >= 0) {
      return { compatible: true, reason: null };
    }
    return {
      compatible: false,
      reason: `需要 Connector ${plugin.minConnectorVersion} 或更高版本`,
    };
  }

  private requirementsMet(plugin: PluginManifest): boolean {
    const files = plugin.requirements?.workspaceFiles || [];
    if (files.length === 0) return true;
    try {
      const workspace = assertAllowedCwd(
        this.context.workspaceRoot ||
          process.env.CODEX_REMOTE_WORKSPACE ||
          path.join(os.homedir(), ".openclaw", "workspace"),
        this.context.allowedRoots,
      );
      return files.every((file) => existsSync(path.join(workspace, file)));
    } catch {
      return false;
    }
  }

  private packageDir(pluginId: string, version: string): string {
    return path.join(this.packagesRoot, pluginId, version);
  }

  private async loadPlugin(pluginId: string, version: string): Promise<ConnectorPlugin> {
    const cacheKey = `${pluginId}@${version}`;
    const cached = this.pluginCache.get(cacheKey);
    if (cached) return cached;
    const pending = (async () => {
      const packageDir = this.packageDir(pluginId, version);
      const manifestPath = path.join(packageDir, "plugin.json");
      if (!existsSync(manifestPath)) {
        throw new ConnectorError("NOT_FOUND", `Installed plugin package is missing: ${pluginId}`);
      }
      const descriptor = JSON.parse(readFileSync(manifestPath, "utf8")) as PluginPackageDescriptor;
      const entry = path.resolve(packageDir, descriptor.entry);
      if (!entry.startsWith(`${packageDir}${path.sep}`) || !existsSync(entry)) {
        throw new ConnectorError("NOT_FOUND", `Plugin entry is missing: ${pluginId}`);
      }
      const module = (await import(`${pathToFileURL(entry).href}?v=${encodeURIComponent(version)}`)) as PluginModule;
      if (typeof module.createPlugin !== "function") {
        throw new ConnectorError("BAD_REQUEST", `Plugin does not export createPlugin: ${pluginId}`);
      }
      const plugin = module.createPlugin(this.context);
      if (plugin.manifest.id !== pluginId) {
        throw new ConnectorError("BAD_REQUEST", `Plugin manifest id mismatch: ${pluginId}`);
      }
      return plugin;
    })();
    this.pluginCache.set(cacheKey, pending);
    try {
      return await pending;
    } catch (error) {
      this.pluginCache.delete(cacheKey);
      throw error;
    }
  }

  private loadInstalled(): Record<string, InstalledPluginState> {
    if (!existsSync(this.stateFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<PluginState> & {
        installed?: unknown;
      };
      return normalizeInstalled(parsed.installed);
    } catch {
      return {};
    }
  }

  private saveInstalled(): void {
    mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    const state: PluginState = { version: 2, installed: this.installed };
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.stateFile);
  }
}
