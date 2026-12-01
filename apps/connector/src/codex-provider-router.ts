import { CodexAppServer, type CodexAppServerOptions } from "./codex-app-server.js";
import { ConnectorError } from "./errors.js";
import type { ModelConfigService } from "./model-config-service.js";

type ThreadMetadata = {
  id?: string;
  modelProvider?: string;
  status?: Record<string, unknown>;
};

type Runtime = {
  server: CodexAppServer;
  ready: Promise<void>;
};

const HISTORY_METHODS = new Set(["thread/read", "thread/items/list", "thread/turns/list"]);

export class CodexProviderRouter {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly threadProviders = new Map<string, string>();
  private readonly threadStatuses = new Map<string, Record<string, unknown>>();
  private readonly requests = new Map<string, { server: CodexAppServer; id: string | number }>();
  private generation = 0;
  private running = false;
  private restarting: Promise<void> | null = null;

  constructor(
    private readonly config: ModelConfigService,
    private readonly callbacks: Pick<CodexAppServerOptions, "onNotification" | "onServerRequest"> & {
      onProviderExit: (threadIds: string[]) => void;
    },
  ) {}

  async start(): Promise<void> {
    await this.runtime(this.config.runtimeCatalog()?.defaultProviderId).ready;
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    this.requests.clear();
    this.threadStatuses.clear();
    this.threadProviders.clear();
    await Promise.all(runtimes.map(({ server }) => server.stop()));
  }

  async restart(): Promise<void> {
    const restart = this.stop().then(() => this.start());
    this.restarting = restart;
    try {
      await restart;
    } finally {
      this.restarting = null;
    }
  }

  async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.restarting) await this.restarting;
    if (!this.running) throw new Error("Codex provider router is not running");
    const catalog = this.config.runtimeCatalog();
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const recordedProvider = threadId ? this.threadProviders.get(threadId) : undefined;
    const managed = catalog?.providers;
    const available = (id: string | undefined) => managed?.some((entry) => entry.id === id && entry.available);
    const requestedProvider = typeof params.modelProvider === "string" ? params.modelProvider : undefined;
    if (requestedProvider && !available(requestedProvider)) {
      throw new ConnectorError("BAD_REQUEST", `Provider ${requestedProvider} is unavailable`);
    }
    const provider = requestedProvider || recordedProvider;
    const selected = provider && available(provider) && (
      !HISTORY_METHODS.has(method) || this.runtimes.has(provider)
    ) ? provider : catalog?.defaultProviderId;
    const runtime = this.runtime(selected);
    await runtime.ready;
    const response = await runtime.server.request<T>(
      method,
      method === "thread/list" && managed ? { ...params, modelProviders: [] } : params,
    );
    if (method === "thread/list") {
      const data = (response as { data: ThreadMetadata[] }).data;
      for (const thread of data) {
        this.recordProvider(thread);
        const status = thread.id && this.threadStatuses.get(thread.id);
        if (status) thread.status = status;
      }
    } else if (method === "thread/start" || method === "thread/read" || method === "thread/resume") {
      this.recordProvider((response as { thread?: ThreadMetadata }).thread);
    }
    return response;
  }

  respond(id: string | number, result: unknown): void {
    const target = this.requests.get(String(id));
    this.requests.delete(String(id));
    target?.server.respond(target.id, result);
  }

  respondError(id: string | number, code: number, message: string): void {
    const target = this.requests.get(String(id));
    this.requests.delete(String(id));
    target?.server.respondError(target.id, code, message);
  }

  private recordProvider(thread?: ThreadMetadata): void {
    if (thread?.id && thread.modelProvider && thread.modelProvider !== "unknown") {
      this.threadProviders.set(thread.id, thread.modelProvider);
    }
  }

  private runtime(provider?: string): Runtime {
    const key = provider || "";
    const existing = this.runtimes.get(key);
    if (existing) return existing;
    const generation = ++this.generation;
    // JSON-RPC IDs are only unique within a single app-server connection.
    const requestKey = (id: string | number) => `${generation}:${id}`;
    const server = new CodexAppServer({
      launch: () => this.config.launchConfig(provider),
      onNotification: (method, params) => {
        if (this.runtimes.get(key)?.server !== server) return;
        if (method === "thread/started") this.recordProvider(params.thread as ThreadMetadata);
        if (method === "thread/status/changed" && typeof params.threadId === "string" && params.status) {
          this.threadStatuses.set(params.threadId, params.status as Record<string, unknown>);
        }
        if (method === "thread/closed" && typeof params.threadId === "string") {
          this.threadStatuses.delete(params.threadId);
        }
        if (method === "serverRequest/resolved" && params.requestId != null) {
          const id = requestKey(String(params.requestId));
          this.requests.delete(id);
          params = { ...params, requestId: id };
        }
        this.callbacks.onNotification(method, params);
      },
      onServerRequest: (id, method, params) => {
        if (this.runtimes.get(key)?.server !== server) return;
        const alias = requestKey(id);
        this.requests.set(alias, { server, id });
        this.callbacks.onServerRequest(alias, method, params);
      },
      onExit: (code, signal) => {
        if (this.runtimes.get(key)?.server !== server) return;
        this.runtimes.delete(key);
        const threadIds = [...this.threadProviders]
          .filter(([, id]) => id === provider || !provider)
          .map(([threadId]) => threadId);
        for (const threadId of threadIds) this.threadStatuses.delete(threadId);
        for (const [id, target] of this.requests) {
          if (target.server !== server) continue;
          this.requests.delete(id);
          this.callbacks.onNotification("serverRequest/resolved", { requestId: id });
        }
        this.callbacks.onProviderExit(threadIds);
        console.error(`[connector] Codex app-server for ${provider || "native config"} exited code=${code} signal=${signal}`);
      },
    });
    const ready = server.start().catch((error) => {
      if (this.runtimes.get(key)?.server === server) this.runtimes.delete(key);
      throw error;
    });
    const runtime = { server, ready };
    this.runtimes.set(key, runtime);
    return runtime;
  }
}
