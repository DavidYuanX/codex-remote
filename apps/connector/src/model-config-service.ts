import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  ManagedModelConfigInputSchema,
  type ManagedModel,
  type ManagedModelConfig,
  type ManagedModelConfigInput,
  type ManagedProviderInput,
  type RuntimeCatalog,
} from "@codex-remote/protocol";
import { configPath } from "./config.js";
import { ConnectorError } from "./errors.js";

type StoredProvider = Omit<ManagedProviderInput, "apiKey" | "clearApiKey"> & {
  apiKey?: string;
};

type StoredModelConfig = Omit<ManagedModelConfigInput, "providers"> & {
  version: 1;
  updatedAt: number;
  providers: StoredProvider[];
};

export type ModelLaunchConfig = {
  args: string[];
  env: NodeJS.ProcessEnv;
};

export type ModelExecConfig = ModelLaunchConfig & {
  providerId: string;
  providerName: string;
  modelId: string;
};

export type ModelTarget = {
  providerId: string;
  providerName: string;
  modelId: string;
};

const BASE_INSTRUCTIONS =
  "You are Codex, a coding agent. You and the user share the same workspace and collaborate with them until their goal is genuinely handled.";

const LOCAL_PROXY_API_KEY = "PROXY_MANAGED";

function isLoopbackBaseUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "::1" ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    );
  } catch {
    return false;
  }
}

function effectiveApiKey(
  provider: StoredProvider,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const stored = provider.apiKey?.trim();
  if (stored) return stored;
  const inherited = env[provider.envKey]?.trim();
  if (inherited) return inherited;
  return isLoopbackBaseUrl(provider.baseUrl) ? LOCAL_PROXY_API_KEY : undefined;
}

function providerCanAuthenticate(provider: StoredProvider): boolean {
  return provider.id === "openai" || Boolean(effectiveApiKey(provider));
}

function defaultConfigPath(): string {
  return path.join(path.dirname(configPath()), "model-config.json");
}

function defaultCatalogPath(file: string): string {
  return path.join(path.dirname(file), "model-catalog.json");
}

function atomicWrite(file: string, contents: string, mode: number): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, contents, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, file);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConnectorError("BAD_REQUEST", "Provider Base URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConnectorError("BAD_REQUEST", "Provider Base URL must use http:// or https://");
  }
  if (url.username || url.password) {
    throw new ConnectorError("BAD_REQUEST", "Provider Base URL cannot contain credentials");
  }
  if (url.search || url.hash) {
    throw new ConnectorError("BAD_REQUEST", "Provider Base URL cannot contain query or hash");
  }
  return url.toString().replace(/\/$/, "");
}

function catalogModel(model: ManagedModel, index: number): Record<string, unknown> {
  const reasoningLevels = model.reasoningEfforts.map((effort) => ({
    effort: effort.id,
    description: effort.description || effort.id,
  }));
  return {
    slug: model.id,
    display_name: model.displayName,
    description: model.description,
    base_instructions: BASE_INSTRUCTIONS,
    supported_reasoning_levels: reasoningLevels,
    ...(reasoningLevels.length > 0
      ? {
          default_reasoning_level:
            model.defaultReasoningEffort || reasoningLevels[0]?.effort,
        }
      : {}),
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority: index,
    supports_reasoning_summaries: reasoningLevels.length > 0,
    default_reasoning_summary: "none",
    truncation_policy: { mode: "bytes", limit: 10_000 },
    supports_parallel_tool_calls: false,
    supports_image_detail_original: false,
    experimental_supported_tools: [],
    input_modalities: model.inputModalities,
    context_window: model.contextWindow,
    max_context_window: model.maxContextWindow,
    effective_context_window_percent: 95,
    additional_speed_tiers: [],
    service_tiers: [],
    supports_search_tool: false,
    support_verbosity: false,
  };
}

function catalogContents(provider: StoredProvider): string {
  return `${JSON.stringify(
    { models: provider.models.map((model, index) => catalogModel(model, index)) },
    null,
    2,
  )}\n`;
}

export class ModelConfigService {
  readonly file: string;
  readonly catalogFile: string;

  constructor(file = defaultConfigPath()) {
    this.file = path.resolve(file);
    this.catalogFile = defaultCatalogPath(this.file);
  }

  get(): ManagedModelConfig {
    const stored = this.readStored();
    return {
      enabled: stored?.enabled || false,
      activeProviderId: stored?.activeProviderId || null,
      activeModelId: stored?.activeModelId || null,
      providers: (stored?.providers || []).map((provider) => ({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        wireApi: provider.wireApi,
        envKey: provider.envKey,
        apiKeyConfigured: providerCanAuthenticate(provider),
        models: provider.models.map((model) => ({
          ...model,
          inputModalities: [...model.inputModalities],
          reasoningEfforts: model.reasoningEfforts.map((effort) => ({ ...effort })),
        })),
      })),
      configPath: this.file,
      catalogPath: this.catalogFile,
      updatedAt: stored?.updatedAt || null,
    };
  }

  save(input: ManagedModelConfigInput): ManagedModelConfig {
    const parsed = ManagedModelConfigInputSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ConnectorError(
        "BAD_REQUEST",
        issue ? `${issue.path.join(".") || "config"}: ${issue.message}` : "Invalid model config",
      );
    }

    const existing = this.readStored();
    const existingProviders = new Map(
      (existing?.providers || []).map((provider) => [provider.id, provider]),
    );
    const providers = parsed.data.providers.map<StoredProvider>((provider) => {
      const previous = existingProviders.get(provider.id);
      const apiKey = provider.clearApiKey
        ? undefined
        : provider.apiKey?.trim() || previous?.apiKey;
      return {
        id: provider.id,
        name: provider.name.trim(),
        baseUrl: normalizeBaseUrl(provider.baseUrl),
        wireApi: provider.wireApi,
        envKey: provider.envKey.trim(),
        ...(apiKey ? { apiKey } : {}),
        models: provider.models.map((model) => ({
          ...model,
          id: model.id.trim(),
          displayName: model.displayName.trim(),
          description: model.description.trim(),
          inputModalities: [...new Set(model.inputModalities)],
          reasoningEfforts: model.reasoningEfforts.map((effort) => ({
            id: effort.id.trim(),
            description: effort.description?.trim() || null,
          })),
        })),
      };
    });

    if (parsed.data.enabled) {
      const activeProvider = providers.find(
        (provider) => provider.id === parsed.data.activeProviderId,
      );
      if (!activeProvider) {
        throw new ConnectorError("BAD_REQUEST", "Active provider does not exist");
      }
      if (!activeProvider.models.some((model) => model.id === parsed.data.activeModelId)) {
        throw new ConnectorError("BAD_REQUEST", "Active model does not exist in the provider");
      }
      if (activeProvider.wireApi !== "responses") {
        throw new ConnectorError("BAD_REQUEST", "The default provider must support the Responses API");
      }
      if (!providerCanAuthenticate(activeProvider)) {
        throw new ConnectorError(
          "BAD_REQUEST",
          `Active provider ${activeProvider.name} needs an API Key or the ${activeProvider.envKey} environment variable`,
        );
      }
    }

    const stored: StoredModelConfig = {
      version: 1,
      enabled: parsed.data.enabled,
      activeProviderId: parsed.data.activeProviderId,
      activeModelId: parsed.data.activeModelId,
      providers,
      updatedAt: Date.now(),
    };
    if (existsSync(this.file)) {
      copyFileSync(this.file, `${this.file}.bak`);
      chmodSync(`${this.file}.bak`, 0o600);
    }
    atomicWrite(this.file, `${JSON.stringify(stored, null, 2)}\n`, 0o600);

    const activeProvider = providers.find(
      (provider) => provider.id === stored.activeProviderId,
    );
    atomicWrite(
      this.catalogFile,
      activeProvider ? catalogContents(activeProvider) : `${JSON.stringify({ models: [] }, null, 2)}\n`,
      0o600,
    );
    return this.get();
  }

  launchConfig(providerId?: string): ModelLaunchConfig {
    const baseArgs = ["app-server", "--listen", "stdio://"];
    const stored = this.readStored();
    if (!stored?.enabled) {
      if (providerId) throw new ConnectorError("BAD_REQUEST", "Managed model config is disabled");
      return { args: baseArgs, env: { ...process.env } };
    }
    const runtime = this.runtimeLaunch(providerId, undefined);
    return {
      args: [...baseArgs, ...runtime.args],
      env: runtime.env,
    };
  }

  execConfig(providerId?: string, modelId?: string): ModelExecConfig {
    const stored = this.readStored();
    if (!stored?.enabled) {
      throw new ConnectorError("BAD_REQUEST", "Managed model config is disabled");
    }
    return this.runtimeLaunch(providerId, modelId);
  }

  private runtimeLaunch(providerId?: string, requestedModelId?: string): ModelExecConfig {
    const stored = this.readStored();
    if (!stored?.enabled) {
      throw new ConnectorError("BAD_REQUEST", "Managed model config is disabled");
    }
    const provider = stored.providers.find(
      (candidate) => candidate.id === (providerId || stored.activeProviderId),
    );
    if (!provider || provider.wireApi !== "responses") {
      throw new ConnectorError("BAD_REQUEST", "Managed model config is incomplete");
    }
    const isDefault = provider.id === stored.activeProviderId;
    const model = requestedModelId
      ? provider.models.find((candidate) => candidate.id === requestedModelId)
      : isDefault
        ? provider.models.find((candidate) => candidate.id === stored.activeModelId)
        : provider.models[0];
    if (!model) {
      throw new ConnectorError(
        "BAD_REQUEST",
        `Model ${requestedModelId || stored.activeModelId || ""} is not available for provider ${provider.id}`,
      );
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (provider.id === "openai") {
      // The built-in provider uses the existing ChatGPT login on this work machine.
      delete env.OPENAI_API_KEY;
    } else {
      const apiKey = effectiveApiKey(provider);
      if (!apiKey) {
        throw new ConnectorError("BAD_REQUEST", `Provider ${provider.id} needs an API key`);
      }
      env[provider.envKey] = apiKey;
    }
    const catalogFile = isDefault ? this.catalogFile : this.providerCatalogFile(provider.id);
    atomicWrite(catalogFile, catalogContents(provider), 0o600);
    const prefix = `model_providers.${provider.id}`;
    return {
      args: [
        "-c",
        `model=${tomlString(model.id)}`,
        "-c",
        `model_provider=${tomlString(provider.id)}`,
        "-c",
        `model_catalog_json=${tomlString(catalogFile)}`,
        ...(provider.id === "openai" ? [] : [
          "-c", `${prefix}.name=${tomlString(provider.name)}`,
          "-c", `${prefix}.base_url=${tomlString(provider.baseUrl)}`,
          "-c", `${prefix}.env_key=${tomlString(provider.envKey)}`,
          "-c", `${prefix}.wire_api=${tomlString(provider.wireApi)}`,
        ]),
      ],
      env,
      providerId: provider.id,
      providerName: provider.name,
      modelId: model.id,
    };
  }

  private providerCatalogFile(providerId: string): string {
    const name = createHash("sha256").update(providerId).digest("hex");
    return path.join(path.dirname(this.catalogFile), "provider-catalogs", `${name}.json`);
  }

  backgroundTarget(providerId?: string, modelId?: string): ModelTarget {
    const config = this.get();
    if (!config.enabled) {
      throw new ConnectorError("BAD_REQUEST", "Managed model config is disabled");
    }
    const available = config.providers.filter(
      (provider) => provider.apiKeyConfigured && provider.models.length > 0,
    );
    if (available.length === 0) {
      throw new ConnectorError("BAD_REQUEST", "No managed model provider is available");
    }

    let provider = providerId
      ? available.find((entry) => entry.id === providerId)
      : undefined;
    if (!providerId && modelId) {
      provider = available.find((entry) =>
        entry.models.some((model) => model.id === modelId),
      );
    }
    if (!provider) {
      provider =
        available.find((entry) => entry.id === "deepseek") ||
        available.find((entry) => entry.id === config.activeProviderId) ||
        available[0];
    }
    if (providerId && !provider) {
      throw new ConnectorError("BAD_REQUEST", `Provider ${providerId} is unavailable`);
    }

    const preferredModels = provider.id === "deepseek"
      ? ["deepseek-chat", "deepseek-flash"]
      : provider.id === config.activeProviderId
        ? [config.activeModelId || "", provider.models[0]?.id || ""]
        : [provider.models[0]?.id || ""];
    const model = modelId
      ? provider.models.find((entry) => entry.id === modelId)
      : preferredModels
          .map((id) => provider?.models.find((entry) => entry.id === id))
          .find(Boolean) || provider.models[0];
    if (!model) {
      throw new ConnectorError("BAD_REQUEST", `Provider ${provider.id} has no available model`);
    }
    return {
      providerId: provider.id,
      providerName: provider.name,
      modelId: model.id,
    };
  }

  runtimeCatalog(providerId?: string): RuntimeCatalog | null {
    const config = this.get();
    if (!config.enabled || !config.activeProviderId) return null;
    const provider = config.providers.find(
      (entry) => entry.id === (providerId || config.activeProviderId),
    );
    if (!provider) return null;
    const defaultModel = provider.id === config.activeProviderId
      ? config.activeModelId
      : provider.models[0]?.id || null;
    return {
      providers: config.providers.map((entry) => ({
        id: entry.id,
        name: entry.name,
        available: entry.wireApi === "responses" && entry.apiKeyConfigured && entry.models.length > 0,
      })),
      defaultProviderId: config.activeProviderId,
      defaultModel,
      models: provider.models.map((model) => ({ ...model, isDefault: model.id === defaultModel })),
    };
  }

  private readStored(): StoredModelConfig | null {
    if (!existsSync(this.file)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new ConnectorError("BAD_REQUEST", `Cannot parse model config at ${this.file}`);
    }
    if (!parsed || typeof parsed !== "object") {
      throw new ConnectorError("BAD_REQUEST", `Invalid model config at ${this.file}`);
    }
    return parsed as StoredModelConfig;
  }
}
