import { randomUUID } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import { WebSocket as WsWebSocket } from "ws";
import {
  ClientRequestParamsSchema,
  ClientRequestSchema,
  ConnectorMessageSchema,
  SessionSummarySchema,
  relayError,
  type AccessPermission,
  type ClientRequest,
  type ClientResponse,
  type ConnectorRequest,
  type ConnectorUpdateState,
  type DeviceSummary,
  type JobStreamEvent,
  type LiveRelayEvent,
  type RelayEvent,
  type RelayError,
  type SessionSummary,
  type StoredRelayEvent,
  type TerminalStreamEvent,
} from "@codex-remote/protocol";
import type { Store } from "./store.js";

type ClientContext = {
  userId: string;
  isAdmin: boolean;
};

type PendingRequest = {
  client: WebSocket;
  clientRequestId: string;
  deviceId: string;
  method: string;
  timer: NodeJS.Timeout;
};

type ConnectorUpdateAttempt = {
  startedAt: number;
  fromVersion: string | null;
  fromCommit: string | null;
  timer: NodeJS.Timeout;
};

type ConnectorMetadata = {
  version: string | null;
  commit: string | null;
  buildTime: string | null;
  protocolVersion: number | null;
  installMode: "installer" | "source" | null;
  updateState: ConnectorUpdateState | null;
};

function parseJson(data: RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function sendJson(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WsWebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

const LIVE_ONLY_NOTIFICATION_METHODS = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "thread/tokenUsage/updated",
  "account/rateLimits/updated",
]);

const DROPPED_NOTIFICATION_METHODS = new Set(["turn/diff/updated"]);

const VIEW_METHODS = new Set([
  "session.history",
  "runtime.catalog",
  "model.config.get",
  "attachment.read",
  "file.read",
  "plugin.list",
  "job.list",
  "job.snapshot",
]);

const SESSION_CONTEXT_METHODS = new Set([
  "runtime.catalog",
  "model.config.get",
  "attachment.upload",
]);

function notificationMethod(
  event: Pick<RelayEvent, "kind"> & { payload?: unknown },
): string | null {
  if (event.kind !== "codex.notification") return null;
  const payload = event.payload;
  if (!payload || typeof payload !== "object") return null;
  return String((payload as Record<string, unknown>).method || "");
}

export function shouldBroadcastRelayEvent(
  event: Pick<RelayEvent, "kind"> & { payload?: unknown },
): boolean {
  const method = notificationMethod(event);
  if (method === null) return true;
  return !DROPPED_NOTIFICATION_METHODS.has(method) && !method.startsWith("item/reasoning/");
}

export function shouldPersistRelayEvent(
  event: Pick<RelayEvent, "kind"> & { payload?: unknown },
): boolean {
  if (!shouldBroadcastRelayEvent(event)) return false;
  const method = notificationMethod(event);
  return method === null || !LIVE_ONLY_NOTIFICATION_METHODS.has(method);
}

export function chooseDeviceId(
  request: Pick<ClientRequest, "deviceId">,
  onlineDeviceIds: Iterable<string>,
): string | null {
  const online = new Set(onlineDeviceIds);
  if (request.deviceId) {
    return online.has(request.deviceId) ? request.deviceId : null;
  }
  return online.values().next().value || null;
}

export class Relay {
  private readonly connectors = new Map<string, WebSocket>();
  private readonly connectorOwners = new Map<string, string | null>();
  private readonly connectorMetadata = new Map<string, ConnectorMetadata>();
  private readonly connectorUpdates = new Map<string, ConnectorUpdateAttempt>();
  private readonly clients = new Map<WebSocket, ClientContext>();
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly store: Store) {}

  onlineDeviceIds(): Set<string> {
    return new Set(this.connectors.keys());
  }

  devicesFor(userId: string, isAdmin: boolean): DeviceSummary[] {
    const now = Date.now();
    return this.store.devicesWithPresence(this.onlineDeviceIds(), userId, isAdmin).map((device) => {
      const meta = this.connectorMetadata.get(device.id);
      const update = this.connectorUpdates.get(device.id);
      return {
        ...device,
        connectorVersion: meta?.version || null,
        connectorCommit: meta?.commit || null,
        connectorBuildTime: meta?.buildTime || null,
        connectorProtocolVersion: meta?.protocolVersion || null,
        connectorInstallMode: meta?.installMode || null,
        connectorUpdating:
          (meta?.updateState
            ? !["healthy", "failed", "rolled-back"].includes(meta.updateState.status)
            : false) ||
          Boolean(update && now - update.startedAt <= 120_000),
        connectorUpdateStartedAt:
          meta?.updateState?.startedAt || update?.startedAt || null,
        connectorUpdateState: meta?.updateState || null,
      };
    });
  }

  sessionsFor(userId: string): SessionSummary[] {
    return this.store.listSessionsForUser(userId, false);
  }

  attachConnector(deviceId: string, socket: WebSocket, ownerUserId: string | null): void {
    const existing = this.connectors.get(deviceId);
    if (existing && existing !== socket) {
      existing.close(4000, "Replaced by a new connector connection");
    }
    this.connectors.set(deviceId, socket);
    this.connectorOwners.set(deviceId, ownerUserId);
    this.store.touchDevice(deviceId);
    this.store.audit("connector.connected", deviceId, ownerUserId);
    sendJson(socket, {
      type: "hello",
      deviceId,
      serverTime: Date.now(),
    });
    this.broadcastDevices();

    socket.on("message", (data) => {
      this.handleConnectorMessage(deviceId, socket, data);
    });
    socket.on("close", () => {
      if (this.connectors.get(deviceId) === socket) {
        this.connectors.delete(deviceId);
        this.connectorOwners.delete(deviceId);
        this.store.audit("connector.disconnected", deviceId, ownerUserId);
        this.failPendingForDevice(deviceId, "Connector disconnected");
        this.broadcastDevices();
      }
    });
    socket.on("error", () => {
      socket.close();
    });
  }

  attachClient(socket: WebSocket, context: ClientContext, afterSeq?: number): void {
    this.clients.set(socket, context);
    this.store.audit("client.connected", "web", context.userId);
    sendJson(socket, {
      type: "hello",
      serverTime: Date.now(),
      online: this.onlineDevicesFor(context).length > 0,
      devices: this.devicesFor(context.userId, context.isAdmin),
      sessions: this.sessionsFor(context.userId),
      latestSeq: this.store.latestEventSeq(),
    });

    if (afterSeq !== undefined) {
      this.replayEvents(socket, context, afterSeq);
    }
    sendJson(socket, {
      type: "synced",
      latestSeq: this.store.latestEventSeq(),
    });

    socket.on("message", (data) => {
      this.handleClientMessage(socket, context, data);
    });
    socket.on("close", () => {
      this.clients.delete(socket);
      this.store.audit("client.disconnected", "web", context.userId);
    });
    socket.on("error", () => {
      socket.close();
    });
  }

  private onlineDevicesFor(context: ClientContext): DeviceSummary[] {
    return this.devicesFor(context.userId, context.isAdmin).filter((device) => device.online);
  }

  private replayEvents(socket: WebSocket, context: ClientContext, afterSeq: number): void {
    const maxEvents = 2_000;
    let cursor = Math.max(0, afterSeq);
    let replayed = 0;
    while (replayed < maxEvents) {
      const events = this.store.listEventsSince(
        cursor,
        Math.min(500, maxEvents - replayed),
      );
      if (events.length === 0) break;
      for (const event of events) {
        if (this.canReceiveEvent(context, event)) {
          sendJson(socket, { type: "event", event });
        }
      }
      cursor = events[events.length - 1].seq;
      replayed += events.length;
      if (events.length < 500) break;
    }
  }

  disconnectDevice(deviceId: string): void {
    const socket = this.connectors.get(deviceId);
    if (socket) socket.close(4003, "Device revoked");
    this.connectors.delete(deviceId);
    this.connectorOwners.delete(deviceId);
    this.connectorMetadata.delete(deviceId);
    this.failPendingForDevice(deviceId, "Device revoked");
    this.broadcastDevices();
    this.broadcastSessions();
  }

  clientCount(): number {
    return this.clients.size;
  }

  notifyAccessChanged(): void {
    this.broadcastDevices();
    this.broadcastSessions();
  }

  private handleConnectorMessage(
    deviceId: string,
    socket: WebSocket,
    data: RawData,
  ): void {
    const parsed = ConnectorMessageSchema.safeParse(parseJson(data));
    if (!parsed.success) return;
    const message = parsed.data;

    if (message.type === "sessions") {
      const sessions: SessionSummary[] = message.sessions
        .filter((session) => SessionSummarySchema.safeParse(session).success)
        .map((session) => ({
          deviceId,
          threadId: session.threadId,
          name: session.name,
          preview: session.preview,
          cwd: session.cwd,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          status: session.status,
          model: session.model,
          modelProvider: session.modelProvider,
          reasoningEffort: session.reasoningEffort ?? null,
          source: session.source ?? null,
        }));
      this.store.replaceSessionsForDevice(deviceId, sessions);
      this.broadcastSessions();
      return;
    }

    if (message.type === "event") {
      if (!shouldBroadcastRelayEvent(message.event)) return;
      if (shouldPersistRelayEvent(message.event)) {
        const stored = this.store.addEvent(deviceId, {
          eventId: message.event.eventId,
          threadId: message.event.threadId,
          kind: message.event.kind,
          at: message.event.at,
          payload: message.event.payload ?? null,
        });
        this.broadcastEvent(stored);
      } else {
        const liveEvent: LiveRelayEvent = {
          ...message.event,
          payload: message.event.payload ?? null,
          deviceId,
          receivedAt: Date.now(),
        };
        this.broadcastEvent(liveEvent);
      }
      return;
    }

    if (message.type === "terminal") {
      this.broadcastTerminal({
        ...message.terminal,
        deviceId,
      } as TerminalStreamEvent);
      return;
    }

    if (message.type === "job") {
      this.broadcastJob({
        ...message.job,
        deviceId,
      } as JobStreamEvent);
      return;
    }

    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (!message.ok && pending.method === "connector.update") {
        this.clearConnectorUpdate(pending.deviceId);
      }
      const response: ClientResponse = {
        type: "response",
        id: pending.clientRequestId,
        ok: message.ok,
        result: message.result,
        error: message.error as RelayError | undefined,
      };
      sendJson(pending.client, response);
      return;
    }

    if (message.type === "connector.update-state") {
      const meta = this.connectorMetadata.get(deviceId);
      if (meta) this.connectorMetadata.set(deviceId, { ...meta, updateState: message.state });
      const update = this.connectorUpdates.get(deviceId);
      if (
        update &&
        ["healthy", "failed", "rolled-back"].includes(message.state.status)
      ) {
        clearTimeout(update.timer);
        this.connectorUpdates.delete(deviceId);
      }
      this.broadcastDevices();
      return;
    }

    if (message.type === "hello") {
      this.store.touchDevice(deviceId);
      const update = this.connectorUpdates.get(deviceId);
      if (
        update &&
        (message.connectorVersion !== update.fromVersion ||
          message.connectorCommit !== update.fromCommit)
      ) {
        clearTimeout(update.timer);
        this.connectorUpdates.delete(deviceId);
      }
      if (
        update &&
        message.connectorUpdateState &&
        ["healthy", "failed", "rolled-back"].includes(message.connectorUpdateState.status)
      ) {
        clearTimeout(update.timer);
        this.connectorUpdates.delete(deviceId);
      }
      this.connectorMetadata.set(deviceId, {
        version: message.connectorVersion || null,
        commit: message.connectorCommit || null,
        buildTime: message.connectorBuildTime || null,
        protocolVersion: message.connectorProtocolVersion || null,
        installMode: message.connectorInstallMode || null,
        updateState: message.connectorUpdateState || null,
      });
      const minimum = Number(process.env.MIN_CONNECTOR_PROTOCOL_VERSION || 0);
      const actual = Number(message.connectorProtocolVersion || 0);
      if (Number.isFinite(minimum) && minimum > 0 && actual < minimum) {
        this.store.audit(
          "connector.incompatible",
          `${deviceId}:protocol=${actual}:minimum=${minimum}`,
          null,
        );
        socket.close(4001, "Connector protocol is too old");
      }
      this.broadcastDevices();
    }
  }

  private handleClientMessage(
    socket: WebSocket,
    context: ClientContext,
    data: RawData,
  ): void {
    const payload = parseJson(data);
    const parsed = ClientRequestSchema.safeParse(payload);
    if (!parsed.success) {
      const requestId =
        payload &&
        typeof payload === "object" &&
        typeof (payload as Record<string, unknown>).id === "string"
          ? String((payload as Record<string, unknown>).id).slice(0, 128)
          : "invalid";
      sendJson(socket, {
        type: "response",
        id: requestId,
        ok: false,
        error: relayError("BAD_REQUEST", "Invalid request"),
      });
      return;
    }
    const request = parsed.data;
    if (request.method === "ping") {
      sendJson(socket, { type: "pong", now: Date.now() });
      return;
    }

    if (request.method === "sessions.list") {
      sendJson(socket, {
        type: "response",
        id: request.id,
        ok: true,
        result: { sessions: this.sessionsFor(context.userId) },
      });
      return;
    }

    const paramsSchema = ClientRequestParamsSchema[request.method];
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) {
      this.respondError(socket, request, "BAD_REQUEST", "Invalid request parameters");
      return;
    }

    const requiredPermission: AccessPermission = VIEW_METHODS.has(request.method)
      ? "view"
      : "control";

    if (request.method === "handoff.export") {
      const deviceId = request.deviceId;
      const threadId = typeof request.params.threadId === "string" ? request.params.threadId : "";
      if (!deviceId || !threadId) {
        this.respondError(socket, request, "BAD_REQUEST", "deviceId and threadId are required");
        return;
      }
      if (
        !this.store.canManageSession(
          context.userId,
          deviceId,
          threadId,
          context.isAdmin,
        )
      ) {
        this.respondError(socket, request, "FORBIDDEN", "Only the session owner can export a handoff");
        return;
      }
    }

    if (request.method === "session.archive") {
      const deviceId = request.deviceId;
      if (!deviceId) {
        this.respondError(socket, request, "BAD_REQUEST", "deviceId is required");
        return;
      }
      const archiveParams = ClientRequestParamsSchema["session.archive"].parse(
        request.params,
      );
      if (
        !this.store.canAccessSession(
          context.userId,
          deviceId,
          archiveParams.threadId,
          "control",
          context.isAdmin,
        )
      ) {
        this.respondError(socket, request, "FORBIDDEN", "Session access denied");
        return;
      }
      const updated = this.store.setSessionArchived(
        deviceId,
        archiveParams.threadId,
        archiveParams.archived,
        context.userId,
      );
      if (!updated) {
        this.respondError(socket, request, "NOT_FOUND", "Session not found");
        return;
      }
      this.broadcastSessions();
      sendJson(socket, {
        type: "response",
        id: request.id,
        ok: true,
        result: { archived: Boolean(updated.archived), session: updated },
      });
      return;
    }

    if (request.method === "connector.update") {
      const deviceId = request.deviceId;
      if (!deviceId) {
        this.respondError(socket, request, "BAD_REQUEST", "deviceId is required");
        return;
      }
      if (!this.store.canManageDevice(context.userId, deviceId, context.isAdmin)) {
        this.respondError(socket, request, "FORBIDDEN", "Only the device owner can update the connector");
        return;
      }
    }

    const deviceId = this.pickDevice(request, context, requiredPermission);
    if (!deviceId) {
      this.respondError(
        socket,
        request,
        "CONNECTOR_OFFLINE",
        "No accessible online Codex connector is available",
      );
      return;
    }

    const paramsRecord = params.data as Record<string, unknown>;
    const threadId = typeof paramsRecord.threadId === "string" ? paramsRecord.threadId : null;
    const sessionPermission = threadId
      ? this.store.permissionForSession(
          context.userId,
          deviceId,
          threadId,
          context.isAdmin,
        )
      : null;
    const deviceAllowed = this.store.canAccessDevice(
      context.userId,
      deviceId,
      requiredPermission,
      context.isAdmin,
    ) || (
      !threadId &&
      SESSION_CONTEXT_METHODS.has(request.method) &&
      this.store.hasAnySessionAccess(
        context.userId,
        deviceId,
        requiredPermission,
        context.isAdmin,
      )
    );
    const sessionAllowed = sessionPermission
      ? sessionPermission === "owner" ||
        (sessionPermission === "control" && requiredPermission === "control") ||
        requiredPermission === "view"
      : false;
    if (!deviceAllowed && !sessionAllowed) {
      this.respondError(socket, request, "FORBIDDEN", "Session access denied");
      return;
    }
    if (threadId && sessionPermission && !sessionAllowed) {
      this.respondError(socket, request, "FORBIDDEN", "Session access denied");
      return;
    }

    const connector = this.connectors.get(deviceId);
    if (!connector) {
      this.respondError(
        socket,
        request,
        "CONNECTOR_OFFLINE",
        "The selected Codex connector is offline",
      );
      return;
    }

    this.forwardRequest(connector, socket, deviceId, request, params.data, context);
  }

  private forwardRequest(
    connector: WebSocket,
    client: WebSocket,
    deviceId: string,
    request: ClientRequest,
    params: Record<string, unknown>,
    context: ClientContext,
  ): void {
    const relayId = randomUUID();
    const timeoutMs =
      request.method === "session.history"
        ? 120_000
        : request.method === "model.config.save"
          ? 120_000
        : request.method === "usage.query"
          ? 180_000
        : request.method === "attachment.upload"
          ? 180_000
          : 60_000;
    const timer = setTimeout(() => {
      this.pending.delete(relayId);
      if (request.method === "connector.update") {
        this.clearConnectorUpdate(deviceId);
      }
      this.respondError(client, request, "TIMEOUT", "Connector request timed out");
    }, timeoutMs);

    this.pending.set(relayId, {
      client,
      clientRequestId: request.id,
      deviceId,
      method: request.method,
      timer,
    });
    const forwarded: ConnectorRequest = {
      type: "request",
      id: relayId,
      method: request.method,
      params,
      actor: {
        userId: context.userId,
        displayName:
          this.store.getUser(context.userId)?.displayName ||
          this.store.getUser(context.userId)?.username ||
          context.userId,
      },
    };
    if (request.method === "connector.update") {
      const meta = this.connectorMetadata.get(deviceId);
      const existing = this.connectorUpdates.get(deviceId);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        this.clearConnectorUpdate(deviceId);
      }, 120_000);
      timer.unref();
      this.connectorUpdates.set(deviceId, {
        startedAt: Date.now(),
        fromVersion: meta?.version || null,
        fromCommit: meta?.commit || null,
        timer,
      });
      this.broadcastDevices();
    }
    if (request.method === "handoff.export" || request.method === "handoff.import") {
      const detail = request.method === "handoff.export"
        ? `${deviceId}:${String(params.threadId || "unknown")}`
        : `${deviceId}:${String((params.bundle as Record<string, unknown> | undefined)?.handoffId || "unknown")}`;
      this.store.audit(request.method, detail, context.userId);
    } else if (request.method === "file.read") {
      this.store.audit("file.read", String(params.path || "unknown"), context.userId);
    } else if (request.method === "file.open") {
      this.store.audit("file.open", String(params.path || "unknown"), context.userId);
    } else if (request.method === "plugin.invoke") {
      const pluginId = typeof params.pluginId === "string" ? params.pluginId : "unknown";
      const action = typeof params.action === "string" ? params.action : "unknown";
      this.store.audit("plugin.invoke", `${pluginId}:${action}`, context.userId);
    } else if (request.method === "plugin.install" || request.method === "plugin.uninstall") {
      const pluginId = typeof params.pluginId === "string" ? params.pluginId : "unknown";
      this.store.audit(request.method, pluginId, context.userId);
    } else if (request.method === "job.start" || request.method === "job.kill") {
      const jobId = typeof params.jobId === "string" ? params.jobId : "new";
      const threadId = typeof params.threadId === "string" ? params.threadId : "unknown";
      this.store.audit(request.method, `${deviceId}:${threadId}:${jobId}`, context.userId);
    }
    sendJson(connector, forwarded);
  }

  private pickDevice(
    request: ClientRequest,
    context: ClientContext,
    permission: AccessPermission,
  ): string | null {
    const threadId =
      typeof request.params.threadId === "string" ? request.params.threadId : null;
    if (request.deviceId) {
      if (!this.connectors.has(request.deviceId)) return null;
      if (
        this.store.canAccessDevice(
          context.userId,
          request.deviceId,
          permission,
          context.isAdmin,
        )
      ) {
        return request.deviceId;
      }
      if (
        !threadId &&
        SESSION_CONTEXT_METHODS.has(request.method) &&
        this.store.hasAnySessionAccess(
          context.userId,
          request.deviceId,
          permission,
          context.isAdmin,
        )
      ) {
        return request.deviceId;
      }
      if (
        threadId &&
        this.store.canAccessSession(
          context.userId,
          request.deviceId,
          threadId,
          permission,
          context.isAdmin,
        )
      ) {
        return request.deviceId;
      }
      return null;
    }
    const accessible = this.devicesFor(context.userId, context.isAdmin)
      .filter((device) => device.online)
      .filter((device) =>
        this.store.canAccessDevice(
          context.userId,
          device.id,
          permission,
          context.isAdmin,
        ),
      )
      .map((device) => device.id);
    return chooseDeviceId(request, accessible);
  }

  private respondError(
    socket: WebSocket,
    request: ClientRequest,
    code: RelayError["code"],
    message: string,
  ): void {
    sendJson(socket, {
      type: "response",
      id: request.id,
      ok: false,
      error: relayError(code, message),
    });
  }

  private clearConnectorUpdate(deviceId: string): void {
    const update = this.connectorUpdates.get(deviceId);
    if (update) clearTimeout(update.timer);
    this.connectorUpdates.delete(deviceId);
    this.broadcastDevices();
  }

  private failPendingForDevice(deviceId: string, message: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.deviceId !== deviceId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      sendJson(pending.client, {
        type: "response",
        id: pending.clientRequestId,
        ok: false,
        error: relayError("CONNECTOR_OFFLINE", message),
      });
    }
  }

  private canReceiveEvent(
    context: ClientContext,
    event: StoredRelayEvent | LiveRelayEvent,
  ): boolean {
    if (!event.deviceId) return false;
    if (event.threadId) {
      if (
        this.store.canAccessSession(
          context.userId,
          event.deviceId,
          event.threadId,
          "view",
          context.isAdmin,
        )
      ) {
        return true;
      }
    }
    return this.store.canAccessDevice(
      context.userId,
      event.deviceId,
      "view",
      context.isAdmin,
    );
  }

  private canReceiveTerminal(
    context: ClientContext,
    terminal: TerminalStreamEvent,
  ): boolean {
    if (!terminal.deviceId) return false;
    return this.store.canAccessSession(
      context.userId,
      terminal.deviceId,
      terminal.threadId,
      "control",
      context.isAdmin,
    );
  }

  private broadcastEvent(event: StoredRelayEvent | LiveRelayEvent): void {
    for (const [client, context] of this.clients) {
      if (this.canReceiveEvent(context, event)) sendJson(client, { type: "event", event });
    }
  }

  private canReceiveJob(context: ClientContext, job: JobStreamEvent): boolean {
    if (!job.deviceId) return false;
    return this.store.canAccessSession(
      context.userId,
      job.deviceId,
      job.threadId,
      "view",
      context.isAdmin,
    );
  }

  private broadcastTerminal(terminal: TerminalStreamEvent): void {
    for (const [client, context] of this.clients) {
      if (this.canReceiveTerminal(context, terminal)) {
        sendJson(client, { type: "terminal", terminal });
      }
    }
  }

  private broadcastJob(job: JobStreamEvent): void {
    for (const [client, context] of this.clients) {
      if (this.canReceiveJob(context, job)) {
        sendJson(client, { type: "job", job });
      }
    }
  }

  private broadcastSessions(): void {
    for (const [client, context] of this.clients) {
      sendJson(client, {
        type: "sessions",
        sessions: this.sessionsFor(context.userId),
      });
    }
  }

  private broadcastDevices(): void {
    for (const [client, context] of this.clients) {
      sendJson(client, {
        type: "devices",
        devices: this.devicesFor(context.userId, context.isAdmin),
      });
    }
  }
}

export type { StoredRelayEvent };
