import { WebSocket } from "ws";
import {
  CLIENT_REQUEST_METHODS,
  type ClientRequestMethod,
  type ConnectorResponse,
  type ConnectorUpdateState,
  type JobStreamEvent,
  type ManagedModelConfig,
  type RelayError,
  type RelayEvent,
  type SessionSummary,
  type TerminalStreamEvent,
} from "@codex-remote/protocol";
import type { ConnectorConfig } from "./config.js";
import { CodexRpcError } from "./codex-app-server.js";
import { ConnectorError } from "./errors.js";
import type { JobManager } from "./job-manager.js";
import type { SessionManager } from "./session-manager.js";
import type { TerminalManager } from "./terminal-manager.js";
import type { ModelConfigService } from "./model-config-service.js";
import { UsageService } from "./usage-service.js";
import type { PluginManager } from "./plugins/manager.js";
import type { PluginActor } from "./plugins/types.js";
import { ConnectorUpdateService } from "./update-service.js";
import {
  CONNECTOR_BUILD_TIME,
  CONNECTOR_COMMIT,
  CONNECTOR_INSTALL_MODE,
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_VERSION,
} from "./build-info.js";

function websocketUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws/connector";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export class RelayClient {
  private socket: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private updateStateTimer: NodeJS.Timeout | null = null;
  private lastReportedUpdateState = "";
  private attempt = 0;
  private readonly queue: string[] = [];
  private readonly usage = new UsageService();
  private readonly updates: ConnectorUpdateService;

  constructor(
    private readonly config: ConnectorConfig,
    private readonly manager: SessionManager,
    private readonly terminals: TerminalManager,
    private readonly jobs: JobManager,
    private readonly modelConfig: ModelConfigService,
    private readonly plugins: PluginManager,
    private readonly onConnected: (() => void) | undefined,
    private readonly getUpdateState: () => ConnectorUpdateState | null,
  ) {
    this.updates = new ConnectorUpdateService(config.serverUrl);
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.updateStateTimer = setInterval(() => this.reportUpdateState(false), 1_000);
    this.updateStateTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.updateStateTimer) clearInterval(this.updateStateTimer);
    this.updateStateTimer = null;
    this.socket?.close(1000, "Connector shutting down");
    this.socket = null;
  }

  sendEvent(event: RelayEvent): void {
    this.send({
      type: "event",
      event,
    });
  }

  sendSessions(sessions: SessionSummary[]): void {
    this.send({
      type: "sessions",
      sessions,
    });
  }

  sendTerminal(terminal: TerminalStreamEvent): void {
    this.sendImmediate({
      type: "terminal",
      terminal,
    });
  }

  sendJob(job: JobStreamEvent): void {
    this.sendImmediate({
      type: "job",
      job,
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(websocketUrl(this.config.serverUrl), {
      headers: {
        Authorization: `Bearer ${this.config.token}`,
      },
      handshakeTimeout: 15_000,
    });
    this.socket = socket;

    socket.on("open", () => {
      this.attempt = 0;
      console.log(`[connector] connected to ${this.config.serverUrl}`);
      const updateState = this.getUpdateState() || undefined;
      this.lastReportedUpdateState = updateState ? JSON.stringify(updateState) : "";
      this.sendImmediate({
        type: "hello",
        deviceName: this.config.deviceName,
        connectorVersion: CONNECTOR_VERSION,
        connectorCommit: CONNECTOR_COMMIT,
        connectorBuildTime: CONNECTOR_BUILD_TIME,
        connectorProtocolVersion: CONNECTOR_PROTOCOL_VERSION,
        connectorInstallMode: CONNECTOR_INSTALL_MODE,
        connectorUpdateState: updateState,
      });
      for (const queued of this.queue.splice(0)) {
        socket.send(queued);
      }
      this.onConnected?.();
      void this.manager.refreshAndPublish().catch((error) => {
        console.error(`[connector] initial session sync failed: ${error.message}`);
      });
    });

    socket.on("message", (data) => {
      let message: Record<string, any>;
      try {
        message = JSON.parse(data.toString()) as Record<string, any>;
      } catch {
        return;
      }
      if (message.type === "request") {
        void this.handleRequest(message);
      }
    });

    socket.on("error", (error) => {
      console.error(`[connector] websocket error: ${error.message}`);
    });

    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private reportUpdateState(force: boolean): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const state = this.getUpdateState();
    const signature = state ? JSON.stringify(state) : "";
    if (!state || (!force && signature === this.lastReportedUpdateState)) return;
    if (signature === this.lastReportedUpdateState) return;
    this.lastReportedUpdateState = signature;
    this.sendImmediate({
      type: "connector.update-state",
      state,
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const base = Math.min(30_000, 1_000 * 2 ** Math.min(this.attempt, 5));
    const delay = Math.round(base * (0.7 + Math.random() * 0.6));
    this.attempt += 1;
    console.log(`[connector] reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
    this.reconnectTimer.unref();
  }

  private async handleRequest(message: Record<string, any>): Promise<void> {
    const id = String(message.id || "");
    const method = String(message.method || "");
    if (!id || !CLIENT_REQUEST_METHODS.includes(method as ClientRequestMethod)) {
      this.sendResponse({
        type: "response",
        id,
        ok: false,
        error: { code: "BAD_REQUEST", message: "Unknown request method" },
      });
      return;
    }

    try {
      const result = await this.dispatch(
        method as ClientRequestMethod,
        (message.params || {}) as Record<string, any>,
        message.actor,
      );
      this.sendResponse({ type: "response", id, ok: true, result });
    } catch (error) {
      this.sendResponse({
        type: "response",
        id,
        ok: false,
        error: this.toRelayError(error),
      });
    }
  }

  private async dispatch(
    method: ClientRequestMethod,
    params: Record<string, any>,
    actor?: PluginActor,
  ): Promise<unknown> {
    switch (method) {
      case "sessions.list":
        return { sessions: await this.manager.refreshAndPublish() };
      case "session.history":
        return this.manager.history(
          String(params.threadId),
          Number(params.limit || 100),
          params.cursor ? String(params.cursor) : null,
        );
      case "session.create":
        return this.manager.createSession({
          cwd: String(params.cwd),
          prompt: params.prompt ? String(params.prompt) : undefined,
          modelProvider: params.modelProvider,
          model: params.model ? String(params.model) : undefined,
          reasoningEffort: params.reasoningEffort
            ? String(params.reasoningEffort)
            : undefined,
          permissionMode: params.permissionMode,
        });
      case "session.settings":
        return this.manager.updateSessionSettings(String(params.threadId), {
          model: params.model ? String(params.model) : undefined,
          reasoningEffort: params.reasoningEffort
            ? String(params.reasoningEffort)
            : undefined,
          permissionMode: params.permissionMode,
        });
      case "session.rename":
        return this.manager.renameSession(
          String(params.threadId),
          String(params.name),
        );
      case "connector.update":
        return this.updates.start();
      case "attachment.upload":
        return this.manager.uploadAttachment({
          name: String(params.name),
          mediaType: String(params.mediaType),
          dataBase64: String(params.dataBase64),
        });
      case "attachment.read":
        return this.manager.readAttachment(String(params.path));
      case "message.send":
        return this.manager.sendMessage(
          String(params.threadId),
          String(params.text || ""),
          String(params.clientMessageId),
          {
            attachments: Array.isArray(params.attachments)
              ? params.attachments
              : undefined,
            model: params.model ? String(params.model) : undefined,
            reasoningEffort: params.reasoningEffort
              ? String(params.reasoningEffort)
              : undefined,
            permissionMode: params.permissionMode,
            sender: actor?.userId
              ? { userId: actor.userId, displayName: actor.displayName }
              : undefined,
          },
        );
      case "turn.interrupt":
        return this.manager.interrupt(String(params.threadId), String(params.turnId));
      case "approval.respond":
        return this.manager.respondApproval(
          String(params.approvalKey),
          params.decision,
        );
      case "runtime.catalog":
        return this.manager.runtimeCatalog(params.modelProvider);
      case "model.config.get":
        return this.modelConfigView();
      case "model.config.save": {
        this.modelConfig.save(params as any);
        await this.manager.restartCodex();
        return this.modelConfigView();
      }
      case "usage.query":
        return this.usage.query({
          from: typeof params.from === "number" ? params.from : undefined,
          to: typeof params.to === "number" ? params.to : undefined,
          model: params.model ? String(params.model) : undefined,
          cwd: params.cwd ? String(params.cwd) : undefined,
        });
      case "file.read":
        return this.manager.readWorkspaceFile(String(params.path));
      case "file.open":
        return this.manager.openWorkspaceFile(String(params.path));
      case "handoff.export":
        if (!actor?.userId) {
          throw new ConnectorError("UNAUTHORIZED", "Handoff export requires an authenticated actor");
        }
        return this.manager.exportHandoff(
          String(params.threadId),
          String(params.note || ""),
          { userId: actor.userId, displayName: actor.displayName },
        );
      case "handoff.import":
        if (!actor?.userId) {
          throw new ConnectorError("UNAUTHORIZED", "Handoff import requires an authenticated actor");
        }
        return this.manager.importHandoff(
          (params.bundle || {}) as Record<string, unknown>,
          params.cwd ? String(params.cwd) : undefined,
          { userId: actor.userId, displayName: actor.displayName },
        );
      case "terminal.list":
        return this.terminals.list(String(params.threadId));
      case "terminal.create":
        return this.terminals.create({
          threadId: String(params.threadId),
          cols: Number(params.cols),
          rows: Number(params.rows),
          label: params.label ? String(params.label) : undefined,
        });
      case "terminal.snapshot":
        return this.terminals.snapshot(String(params.terminalId));
      case "terminal.write":
        return this.terminals.write(
          String(params.terminalId),
          String(params.dataBase64),
        );
      case "terminal.resize":
        return this.terminals.resize(
          String(params.terminalId),
          Number(params.cols),
          Number(params.rows),
        );
      case "terminal.rename":
        return this.terminals.rename(
          String(params.terminalId),
          String(params.label),
        );
      case "terminal.close":
        return this.terminals.close(String(params.terminalId));
      case "job.list":
        return this.jobs.list(String(params.threadId));
      case "job.start":
        return this.jobs.start({
          threadId: String(params.threadId),
          kind: params.kind === "command" ? "command" : "subagent",
          label: params.label ? String(params.label) : undefined,
          prompt: params.prompt ? String(params.prompt) : undefined,
          command: params.command ? String(params.command) : undefined,
          modelProvider: params.modelProvider ? String(params.modelProvider) : undefined,
          model: params.model ? String(params.model) : undefined,
          reasoningEffort: params.reasoningEffort ? String(params.reasoningEffort) : undefined,
          writeAccess: Boolean(params.writeAccess),
          allowGptUsage: Boolean(params.allowGptUsage),
        });
      case "job.snapshot":
        return this.jobs.snapshot(
          String(params.jobId),
          params.threadId ? String(params.threadId) : undefined,
        );
      case "job.kill":
        return this.jobs.kill(
          String(params.jobId),
          params.threadId ? String(params.threadId) : undefined,
          params.reason ? String(params.reason) : undefined,
        );
      case "plugin.list":
        return { plugins: await this.plugins.list() };
      case "plugin.install":
        return { plugin: await this.plugins.install(String(params.pluginId)) };
      case "plugin.uninstall":
        return { plugin: await this.plugins.uninstall(String(params.pluginId)) };
      case "plugin.invoke": {
        if (!actor?.userId) {
          throw new ConnectorError("UNAUTHORIZED", "Plugin invocation requires an authenticated actor");
        }
        return this.plugins.invoke(
          String(params.pluginId),
          String(params.action),
          (params.input || {}) as Record<string, unknown>,
          actor,
        );
      }
      case "ping":
        return { pong: Date.now() };
    }
  }

  private toRelayError(error: unknown): RelayError {
    if (error instanceof ConnectorError) {
      return { code: error.code, message: error.message };
    }
    if (error instanceof CodexRpcError) {
      return { code: "BAD_REQUEST", message: error.message };
    }
    return {
      code: "INTERNAL",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  private async modelConfigView(): Promise<ManagedModelConfig> {
    const config = this.modelConfig.get();
    try {
      return { ...config, native: await this.manager.nativeModelConfig() };
    } catch (error) {
      console.error(
        `[connector] native model config read failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { ...config, native: null };
    }
  }

  private sendResponse(response: ConnectorResponse): void {
    this.send(response);
  }

  private send(message: unknown): void {
    const encoded = JSON.stringify(message);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(encoded);
      return;
    }
    if (this.queue.length >= 3000) this.queue.shift();
    this.queue.push(encoded);
  }

  private sendImmediate(message: unknown): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }
}
