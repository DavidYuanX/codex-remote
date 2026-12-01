import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ApprovalDecision,
  ApprovalView,
  CodexItemEntry,
  HandoffArtifact,
  HandoffBundle,
  HandoffTranscriptEntry,
  HistoryResult,
  MessageAttachment,
  MessageSendResult,
  MessageSender,
  NativeModelConfig,
  PermissionMode,
  RelayEvent,
  RuntimeCatalog,
  SessionSummary,
  WorkspaceFileContent,
} from "@codex-remote/protocol";
import { CodexAppServer, CodexRpcError } from "./codex-app-server.js";
import { AttachmentStore } from "./attachments.js";
import { assertAllowedCwd } from "./config.js";
import { ConnectorError } from "./errors.js";
import type { ParentThreadActivity } from "./job-followup-dispatcher.js";
import { MessageSenderStore } from "./message-senders.js";
import type { ModelConfigService } from "./model-config-service.js";

function itemText(item: Record<string, any>): string {
  if (typeof item.text === "string") return item.text;
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .map((entry: Record<string, any>) => (typeof entry?.text === "string" ? entry.text : ""))
    .filter(Boolean)
    .join("\n");
}

function artifactMime(file: string): string {
  const extension = path.extname(file).toLowerCase();
  if (extension === ".md" || extension === ".markdown") return "text/markdown";
  if (extension === ".html" || extension === ".htm") return "text/html";
  if (extension === ".json") return "application/json";
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  if (extension === ".pdf") return "application/pdf";
  return "text/plain";
}

function localLinkPath(value: string): string | null {
  if (value.startsWith("file://")) {
    try { return decodeURIComponent(new URL(value).pathname); } catch { return null; }
  }
  if (/^\/[^/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    try { return decodeURIComponent(value); } catch { return value; }
  }
  return null;
}

type RawThread = Record<string, any>;
type RawTurn = Record<string, any>;
type RawModel = Record<string, any>;

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
}

type SessionSettingsInput = {
  model?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
};

type SendMessageInput = SessionSettingsInput & {
  attachments?: MessageAttachment[];
  sender?: MessageSender;
  automated?: boolean;
  deferIfBusy?: boolean;
};

type EffectiveSessionSettings = {
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
  permissionMode: PermissionMode;
};

type ActiveTurnProbe =
  | { status: "active"; turnId: string }
  | { status: "idle" }
  | { status: "unknown" };

type SessionSettingsResult = {
  applied: boolean;
  session: SessionSummary;
  settings: EffectiveSessionSettings;
};

type PendingApproval = {
  rpcId: string | number;
  key: string;
  method: string;
  params: Record<string, any>;
  view: ApprovalView;
};

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
]);

const SESSION_BUSY_MESSAGE =
  "The session is open in another Codex client. Close the local window or wait for it to finish, then try again.";
const WRITER_CONFLICT_PATTERN =
  /already has an active writer|thread-store conflict|writer lock|locked by another/i;
const STALE_TURN_PATTERN =
  /expected.?turn|turn.?id mismatch|turn.*(?:not found|not active|not in progress|no longer active|already completed)|no active turn/i;
const EMPTY_ROLLOUT_PATTERN =
  /thread-store internal error.*\bis empty\b|rollout at .*\bis empty\b/i;
const THREAD_READ_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

const PERMISSION_SETTINGS: Record<
  PermissionMode,
  {
    permissions: string;
    approvalPolicy: string;
    approvalsReviewer?: string;
  }
> = {
  "request-approval": {
    permissions: ":workspace",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  },
  "auto-review": {
    permissions: ":workspace",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  },
  "full-access": {
    permissions: ":danger-full-access",
    approvalPolicy: "never",
  },
};

type SettingPath = string | readonly string[];

function nestedValue(value: unknown, path: SettingPath): unknown {
  const parts = typeof path === "string" ? path.split(".") : path;
  let current: unknown = value;
  for (const part of parts) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function firstString(value: unknown, paths: readonly SettingPath[]): string | null {
  for (const path of paths) {
    const candidate = nestedValue(value, path);
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

function positiveInteger(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.floor(number);
}

function isMethodUnsupported(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) return false;
  return (
    error.code === -32601 ||
    /method not found|unknown method|not supported/i.test(error.message)
  );
}

function isWriterConflict(error: unknown): boolean {
  if (error instanceof ConnectorError) {
    return error.message === SESSION_BUSY_MESSAGE || WRITER_CONFLICT_PATTERN.test(error.message);
  }
  return WRITER_CONFLICT_PATTERN.test(error instanceof Error ? error.message : String(error));
}

function isStaleTurnError(error: unknown): boolean {
  return STALE_TURN_PATTERN.test(error instanceof Error ? error.message : String(error));
}

function isInvalidCursorError(error: unknown): boolean {
  return /invalid cursor|stale cursor/i.test(
    error instanceof Error ? error.message : String(error),
  );
}

function isTransientThreadReadError(error: unknown): boolean {
  return EMPTY_ROLLOUT_PATTERN.test(
    error instanceof Error ? error.message : String(error),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SessionManager {
  onEvent: (event: RelayEvent) => void = () => {};
  onSessions: (sessions: SessionSummary[]) => void = () => {};
  onThreadIdle: (threadId: string) => void = () => {};
  onUserMessage: (threadId: string) => void = () => {};

  private readonly sessions = new Map<string, SessionSummary>();
  private readonly loadedThreads = new Set<string>();
  private readonly activeTurns = new Map<string, string>();
  private readonly idleThreads = new Set<string>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly approvalsByRpc = new Map<string, PendingApproval>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshInFlight: Promise<SessionSummary[]> | null = null;
  private catalogCache: { value: RuntimeCatalog; expiresAt: number } | null = null;
  private catalogInFlight: Promise<RuntimeCatalog> | null = null;
  private restartInFlight: Promise<void> | null = null;
  private readonly attachments: AttachmentStore;
  private readonly messageSenders: MessageSenderStore;

  constructor(
    private readonly codex: Pick<CodexAppServer, "request" | "respond" | "respondError" | "restart">,
    private readonly deviceId: string,
    private readonly allowedRoots: string[],
    attachmentRoot?: string,
    messageSendersFile?: string,
    private readonly modelConfig?: ModelConfigService,
  ) {
    this.attachments = new AttachmentStore(attachmentRoot);
    this.messageSenders = new MessageSenderStore(messageSendersFile);
  }

  uploadAttachment(input: {
    name: string;
    mediaType: string;
    dataBase64: string;
  }): MessageAttachment {
    return this.attachments.save(input);
  }

  readAttachment(filePath: string) {
    return this.attachments.read(filePath);
  }

  async openWorkspaceFile(filePath: string): Promise<{ ok: true; path: string; opener: string }> {
    let resolved: string;
    try {
      resolved = assertAllowedCwd(filePath, this.allowedRoots);
    } catch (error) {
      throw new ConnectorError(
        "FORBIDDEN",
        error instanceof Error ? error.message : String(error),
      );
    }
    const info = await stat(resolved);
    if (!info.isFile()) throw new ConnectorError("BAD_REQUEST", "只能打开普通文件");
    const run = (command: string, args: string[]) =>
      new Promise<{ code: number; stderr: string }>((resolve) => {
        const child = spawn(command, args, {
          cwd: os.homedir(),
          env: { ...process.env, HOME: os.homedir() },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGTERM"), 8_000);
        child.stderr.on("data", (chunk) => {
          stderr = `${stderr}${String(chunk)}`.slice(-4_000);
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ code: -1, stderr: error.message });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? -1, stderr });
        });
      });

    let result: { code: number; stderr: string };
    let opener = "system";
    if (process.platform === "darwin") {
      opener = "Google Chrome";
      result = await run("open", ["-a", "Google Chrome", resolved]);
      if (result.code !== 0) {
        opener = "default app";
        result = await run("open", [resolved]);
      }
    } else if (process.platform === "win32") {
      opener = "shell";
      result = await run("cmd.exe", ["/c", "start", "", resolved]);
    } else {
      opener = "xdg-open";
      result = await run("xdg-open", [resolved]);
    }
    if (result.code !== 0) {
      throw new ConnectorError(
        "INTERNAL",
        `打开文件失败：${result.stderr || `opener exit ${result.code}`}`,
      );
    }
    return { ok: true, path: resolved, opener };
  }

  async readWorkspaceFile(filePath: string): Promise<WorkspaceFileContent> {
    let resolved: string;
    try {
      resolved = assertAllowedCwd(filePath, this.allowedRoots);
    } catch (error) {
      throw new ConnectorError(
        "FORBIDDEN",
        error instanceof Error ? error.message : String(error),
      );
    }
    const info = await stat(resolved);
    if (!info.isFile()) throw new ConnectorError("BAD_REQUEST", "只能预览普通文件");
    const limit = 2_000_000;
    const length = Math.min(info.size, limit);
    const handle = await open(resolved, "r");
    const buffer = Buffer.alloc(length);
    try {
      await handle.read(buffer, 0, length, 0);
    } finally {
      await handle.close();
    }
    const extension = path.extname(resolved).toLowerCase();
    const knownTextExtension = new Set([
      ".md", ".markdown", ".json", ".html", ".htm", ".css", ".js", ".mjs",
      ".cjs", ".ts", ".tsx", ".jsx", ".txt", ".yaml", ".yml", ".xml", ".csv",
      ".log", ".sql",
    ]).has(extension);
    if (!knownTextExtension && buffer.includes(0)) {
      throw new ConnectorError("BAD_REQUEST", "二进制文件暂不支持在浏览器中预览");
    }
    const mimeType =
      extension === ".md" || extension === ".markdown" ? "text/markdown" :
      extension === ".json" ? "application/json" :
      extension === ".html" || extension === ".htm" ? "text/html" :
      extension === ".css" ? "text/css" :
      extension === ".js" || extension === ".mjs" || extension === ".cjs" ||
        extension === ".ts" || extension === ".tsx" || extension === ".jsx"
        ? "text/javascript"
        : "text/plain";
    return {
      path: resolved,
      name: path.basename(resolved),
      size: info.size,
      text: buffer.toString("utf8").replaceAll("\0", "\uFFFD"),
      truncated: info.size > limit,
      mimeType,
    };
  }

  async exportHandoff(
    threadId: string,
    note: string,
    actor: MessageSender,
  ): Promise<HandoffBundle> {
    const session = await this.ensureSession(threadId);
    const items = await this.readAllThreadItems(threadId);
    const transcript: HandoffTranscriptEntry[] = items.map((entry) => {
      const item = entry.item || {};
      const text = itemText(item);
      return {
        turnId: entry.turnId,
        itemId: String(item.id || ""),
        type: String(item.type || "unknown"),
        text: text || `[${String(item.type || "unknown")}]`,
        sender: entry.sender || null,
        at: entry.completedAtMs || entry.startedAtMs || null,
      };
    });

    const linkedPaths = new Set<string>();
    for (const entry of transcript) {
      for (const match of entry.text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const linked = localLinkPath(match[1]);
        if (linked) linkedPaths.add(linked);
      }
    }
    for (const entry of items) {
      const content = Array.isArray(entry.item?.content) ? entry.item.content : [];
      for (const part of content) {
        if (part?.type === "localImage" && typeof part.path === "string") linkedPaths.add(part.path);
      }
      const changes = Array.isArray(entry.item?.changes) ? entry.item.changes : [];
      for (const change of changes) {
        if (typeof change?.path === "string") linkedPaths.add(change.path);
      }
    }

    const artifacts: HandoffArtifact[] = [];
    let artifactBytes = 0;
    for (const candidate of linkedPaths) {
      if (artifacts.length >= 30 || artifactBytes >= 15_000_000) break;
      let resolved: string;
      try { resolved = assertAllowedCwd(candidate, this.allowedRoots); } catch { continue; }
      const info = await stat(resolved).catch(() => null);
      if (!info?.isFile() || info.size > 5_000_000 || artifactBytes + info.size > 15_000_000) continue;
      const data = await readFile(resolved);
      artifactBytes += data.length;
      artifacts.push({
        path: resolved,
        name: `${String(artifacts.length + 1).padStart(2, "0")}-${path.basename(resolved).replace(/[^\w.-]+/g, "_")}`,
        mediaType: artifactMime(resolved),
        size: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
        dataBase64: data.toString("base64"),
      });
    }

    const sessionName = session.name || session.preview || threadId;
    const recent = transcript
      .filter((entry) => ["userMessage", "agentMessage"].includes(entry.type) && entry.text.trim())
      .slice(-10);
    const handoffMarkdown = [
      `# 跨机会话交接：${sessionName}`,
      "",
      `- 来源设备：${session.deviceName || os.hostname()}`,
      `- 来源会话：${threadId}`,
      `- 来源用户：${actor.displayName}`,
      `- 来源工作区：${session.cwd}`,
      `- 交接时间：${new Date().toISOString()}`,
      "",
      "## 交接说明",
      "",
      note.trim() || "未填写额外说明。",
      "",
      "## 最近对话",
      "",
      ...recent.flatMap((entry) => [
        `### ${entry.type === "userMessage" ? `用户 · ${entry.sender?.displayName || "未知"}` : "助手"}`,
        "",
        entry.text.slice(0, 8_000),
        "",
      ]),
      "## 完整记录",
      "",
      "完整会话记录见同目录 `transcript.jsonl`，引用文件见 `artifacts/`。",
      "",
    ].join("\n");

    return {
      schemaVersion: 1,
      handoffId: randomUUID(),
      createdAt: Date.now(),
      note,
      source: {
        deviceId: this.deviceId,
        deviceName: session.deviceName || os.hostname(),
        threadId,
        sessionName,
        cwd: session.cwd,
        userId: actor.userId,
        displayName: actor.displayName,
      },
      session,
      transcript,
      artifacts,
      handoffMarkdown,
    };
  }

  async importHandoff(
    rawBundle: Record<string, unknown>,
    targetCwd: string | undefined,
    actor: MessageSender,
  ): Promise<{ session: SessionSummary; handoffDir: string }> {
    const bundle = rawBundle as unknown as HandoffBundle;
    if (
      bundle?.schemaVersion !== 1 ||
      typeof bundle.handoffId !== "string" ||
      !/^[a-f0-9-]{16,64}$/i.test(bundle.handoffId) ||
      !bundle.source?.threadId ||
      typeof bundle.handoffMarkdown !== "string" ||
      !Array.isArray(bundle.transcript) ||
      !Array.isArray(bundle.artifacts)
    ) {
      throw new ConnectorError("BAD_REQUEST", "交接包格式不正确");
    }
    const cwd = assertAllowedCwd(targetCwd || this.allowedRoots[0], this.allowedRoots);
    const handoffDir = path.join(cwd, ".codex-remote", "handoffs", bundle.handoffId);
    await mkdir(path.join(handoffDir, "artifacts"), { recursive: true, mode: 0o700 });
    const artifactManifest = [];
    for (const [index, artifact] of bundle.artifacts.entries()) {
      if (
        !artifact ||
        typeof artifact.name !== "string" ||
        typeof artifact.dataBase64 !== "string" ||
        Buffer.byteLength(artifact.dataBase64, "base64") > 5_000_000
      ) continue;
      const safeName = `${String(index + 1).padStart(2, "0")}-${path.basename(artifact.name).replace(/[^\w.-]+/g, "_")}`;
      const data = Buffer.from(artifact.dataBase64, "base64");
      const sha256 = createHash("sha256").update(data).digest("hex");
      if (artifact.sha256 && artifact.sha256 !== sha256) continue;
      await writeFile(path.join(handoffDir, "artifacts", safeName), data, { mode: 0o600 });
      artifactManifest.push({
        name: safeName,
        sourcePath: artifact.path,
        mediaType: artifact.mediaType,
        size: data.length,
        sha256,
      });
    }
    const manifest = {
      schemaVersion: bundle.schemaVersion,
      handoffId: bundle.handoffId,
      createdAt: bundle.createdAt,
      note: bundle.note,
      source: bundle.source,
      session: bundle.session,
      artifactCount: artifactManifest.length,
      transcriptCount: bundle.transcript.length,
      artifacts: artifactManifest,
    };
    await writeFile(path.join(handoffDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await writeFile(path.join(handoffDir, "handoff.md"), bundle.handoffMarkdown, { mode: 0o600 });
    await writeFile(
      path.join(handoffDir, "transcript.jsonl"),
      bundle.transcript.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { mode: 0o600 },
    );
    const relativeDir = path.relative(cwd, handoffDir);
    const prompt = [
      "这是一次跨机 Codex 会话交接。",
      "",
      `来源会话：${bundle.source.sessionName || bundle.source.threadId}`,
      `来源设备：${bundle.source.deviceName || bundle.source.deviceId}`,
      `来源用户：${bundle.source.displayName}`,
      `交接包：${relativeDir}`,
      "",
      `请先完整阅读 ${path.join(relativeDir, "handoff.md")} 和 ${path.join(relativeDir, "manifest.json")}。`,
      "需要追溯时再读取 transcript.jsonl 和 artifacts/。",
      "不要重新执行已经完成的工作；先总结你理解到的上下文、当前状态和下一步，等待用户确认后再开始修改。",
    ].join("\n");
    const created = await this.createSession({
      cwd,
      prompt,
      permissionMode: "request-approval",
      sender: actor,
    });
    return { session: created.session, handoffDir };
  }

  private async readAllThreadItems(threadId: string): Promise<CodexItemEntry[]> {
    const items: CodexItemEntry[] = [];
    let cursor: string | null | undefined = null;
    for (let page = 0; page < 50 && items.length < 5_000; page += 1) {
      const response: { data: CodexItemEntry[]; nextCursor?: string | null } =
        await this.codex.request<{ data: CodexItemEntry[]; nextCursor?: string | null }>(
          "thread/items/list",
          { threadId, limit: 200, cursor: cursor || undefined, sortDirection: "desc" },
        );
      items.push(...response.data.map((entry: CodexItemEntry) => this.withSender(threadId, entry)));
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    return items.reverse();
  }

  async listSessions(): Promise<SessionSummary[]> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.loadSessions();
    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  async refreshAndPublish(): Promise<SessionSummary[]> {
    const sessions = await this.listSessions();
    this.sessions.clear();
    for (const session of sessions) this.sessions.set(session.threadId, session);
    this.onSessions(sessions);
    return sessions;
  }

  async resolveSession(threadId: string): Promise<SessionSummary> {
    return this.ensureSession(threadId);
  }

  async probeParentActivity(threadId: string): Promise<ParentThreadActivity> {
    if (this.activeTurns.has(threadId)) return "busy";
    if (this.idleThreads.has(threadId)) return "idle";
    try {
      const probe = await this.detectActiveTurn(threadId);
      return probe.status === "active" ? "busy" : probe.status;
    } catch {
      return "unknown";
    }
  }

  scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshAndPublish().catch((error) => {
        console.error(`[connector] session refresh failed: ${error.message}`);
      });
    }, 750);
    this.refreshTimer.unref();
  }

  async history(
    threadId: string,
    limit = 100,
    cursor: string | null = null,
  ): Promise<HistoryResult> {
    const thread = await this.readThread(threadId);
    const session = this.normalizeSession(thread);
    this.sessions.set(threadId, session);
    this.observeThreadStatus(threadId, session.status);

    const maxItems = Math.max(1, Math.min(limit, 2000));
    const readItems = (pageCursor?: string) =>
      this.codex.request<{
        data: CodexItemEntry[];
        nextCursor?: string | null;
      }>("thread/items/list", {
        threadId,
        cursor: pageCursor || undefined,
        limit: Math.min(200, maxItems),
        sortDirection: "desc",
      });
    let page: { data: CodexItemEntry[]; nextCursor?: string | null };
    try {
      page = await readItems(cursor || undefined);
    } catch (error) {
      if (!cursor || !isInvalidCursorError(error)) throw error;
      console.warn(`[connector] stale history cursor for ${threadId}; reloading latest page`);
      page = await readItems();
    }
    const items = [...page.data].reverse().map((entry) => this.withSender(threadId, entry));
    const turns = cursor
      ? []
      : (
          await this.codex.request<{ data: RawTurn[] }>("thread/turns/list", {
            threadId,
            limit: 100,
            sortDirection: "desc",
          })
        ).data;
    const approvals = [...this.approvals.values()]
      .map((pending) => pending.view)
      .filter((approval) => approval.threadId === threadId);
    return {
      session,
      items,
      turns,
      approvals,
      nextCursor: page.nextCursor || null,
    };
  }

  async createSession(input: {
    cwd: string;
    prompt?: string;
    model?: string;
    modelProvider?: string;
    reasoningEffort?: string;
    permissionMode?: PermissionMode;
    sender?: MessageSender;
  }): Promise<{ session: SessionSummary; turn?: RawTurn }> {
    const cwd = assertAllowedCwd(input.cwd, this.allowedRoots);
    const settings = await this.resolveSessionSettings(input, undefined, input.modelProvider);
    const permissions = PERMISSION_SETTINGS[settings.permissionMode];
    const response = await this.codex.request<{ thread: RawThread }>("thread/start", {
      cwd,
      model: settings.model,
      ...(settings.modelProvider ? { modelProvider: settings.modelProvider } : {}),
      ...permissions,
      serviceName: "codex_remote_connector",
    });
    const session = this.normalizeSession(response.thread);
    this.assertThreadProvider(settings.modelProvider, session.modelProvider);
    this.sessions.set(session.threadId, session);
    this.loadedThreads.add(session.threadId);
    this.markThreadIdle(session.threadId);
    let turn: RawTurn | undefined;
    if (input.prompt?.trim()) {
      const sent = await this.sendMessage(
        session.threadId,
        input.prompt.trim(),
        randomUUID(),
        { ...settings, sender: input.sender },
      );
      turn = sent.turn;
    }
    this.scheduleRefresh();
    return { session, turn };
  }

  async sendMessage(
    threadId: string,
    text: string,
    clientMessageId: string,
    input: SendMessageInput = {},
  ): Promise<MessageSendResult> {
    const result = await this.withThreadLock(threadId, async () => {
      const session = await this.ensureSession(threadId);
      assertAllowedCwd(session.cwd, this.allowedRoots);
      const settings = await this.resolveSessionSettings(input, session);
      const permissions = PERMISSION_SETTINGS[settings.permissionMode];
      const attachments = input.attachments || [];
      if (!text.trim() && attachments.length === 0) {
        throw new ConnectorError("BAD_REQUEST", "Message text or an attachment is required");
      }
      if (attachments.length > 0) {
        await this.assertImageInputSupported(session, settings);
      }
      if (input.sender) this.messageSenders.set(threadId, clientMessageId, input.sender);
      const turnInput = this.buildTurnInput(text, attachments);
      const currentProvider = settings.modelProvider
        ? null
        : await this.currentProviderId().catch(() => null);
      if (
        currentProvider &&
        session.modelProvider &&
        session.modelProvider !== "unknown" &&
        currentProvider !== session.modelProvider
      ) {
        throw new ConnectorError(
          "BAD_REQUEST",
          `This chat uses ${session.modelProvider}, but your current provider is ${currentProvider}. Switch to ${session.modelProvider} to continue.`,
        );
      }

      try {
        if (!this.loadedThreads.has(threadId)) {
          await this.resumeThread(threadId, session.cwd, settings, session.model);
        }

        const activeTurnId = await this.resolveActiveTurnId(threadId);
        if (activeTurnId && input.deferIfBusy) {
          throw new ConnectorError("FORBIDDEN", SESSION_BUSY_MESSAGE);
        }

        const steerActiveTurn = async (turnId: string): Promise<MessageSendResult> => {
          const response = await this.codex.request<{ turnId: string }>("turn/steer", {
            threadId,
            expectedTurnId: turnId,
            input: turnInput,
            clientUserMessageId: clientMessageId,
          });
          this.markTurnActive(threadId, String(response.turnId || turnId));
          return {
            turn: { id: response.turnId, status: "inProgress", items: [] },
            threadId,
            session,
          };
        };

        if (activeTurnId) {
          try {
            return await steerActiveTurn(activeTurnId);
          } catch (error) {
            if (!isStaleTurnError(error)) throw error;
            this.clearTurnState(threadId);
            const current = await this.detectActiveTurn(threadId);
            if (current.status === "active" && current.turnId !== activeTurnId) {
              return steerActiveTurn(current.turnId);
            }
            if (current.status === "active") throw error;
          }
        }

        this.clearTurnState(threadId);
        const response = await this.codex.request<{ turn: RawTurn }>("turn/start", {
          threadId,
          input: turnInput,
          clientUserMessageId: clientMessageId,
          model: settings.model,
          effort: settings.reasoningEffort,
          ...permissions,
        });
        if (response.turn?.id) {
          this.markTurnActive(threadId, String(response.turn.id));
        } else {
          this.clearTurnState(threadId);
        }
        return {
          turn: response.turn,
          threadId,
          session,
        };
      } catch (error) {
        if (!isWriterConflict(error)) throw error;
        throw new ConnectorError("FORBIDDEN", SESSION_BUSY_MESSAGE);
      }
    });
    if (!input.automated) this.onUserMessage(threadId);
    return result;
  }

  async sendAutomatedMessage(
    threadId: string,
    text: string,
    clientMessageId: string,
  ): Promise<boolean> {
    try {
      await this.sendMessage(threadId, text, clientMessageId, {
        automated: true,
        deferIfBusy: true,
        sender: {
          userId: "codex-remote-followup",
          displayName: "Codex Remote",
        },
      });
      return true;
    } catch (error) {
      if (
        error instanceof ConnectorError &&
        error.code === "FORBIDDEN" &&
        error.message === SESSION_BUSY_MESSAGE
      ) {
        return false;
      }
      throw error;
    }
  }

  async updateSessionSettings(
    threadId: string,
    input: SessionSettingsInput,
  ): Promise<SessionSettingsResult> {
    return this.withThreadLock(threadId, async () => {
      const session = await this.ensureSession(threadId);
      const settings = await this.resolveSessionSettings(input, session);
      if (!this.loadedThreads.has(threadId)) {
        return { applied: false, session, settings };
      }

      const update: Record<string, unknown> = { threadId };
      if (input.model) update.model = settings.model;
      if (input.reasoningEffort) update.effort = settings.reasoningEffort;
      if (input.permissionMode) {
        Object.assign(update, PERMISSION_SETTINGS[settings.permissionMode]);
      }
      if (Object.keys(update).length === 1) {
        return { applied: false, session, settings };
      }

      try {
        await this.codex.request("thread/settings/update", update);
      } catch (error) {
        if (isMethodUnsupported(error)) {
          return { applied: false, session, settings };
        }
        throw error;
      }

      const updated: SessionSummary = {
        ...session,
        model: settings.model || session.model,
        reasoningEffort: settings.reasoningEffort ?? session.reasoningEffort ?? null,
      };
      this.sessions.set(threadId, updated);

      const reviewer = PERMISSION_SETTINGS[settings.permissionMode].approvalsReviewer;
      if (input.permissionMode && reviewer) {
        const turnId = await this.resolveActiveTurnId(threadId);
        if (turnId) {
          try {
            await this.codex.request("turn/settings/update", {
              threadId,
              turnId,
              approvalsReviewer: reviewer,
            });
          } catch {
            // The next turn still uses the reviewer selected on the thread.
          }
        }
      }

      return { applied: true, session: updated, settings };
    });
  }

  async renameSession(threadId: string, name: string): Promise<SessionSummary> {
    return this.withThreadLock(threadId, async () => {
      const session = await this.ensureSession(threadId);
      const trimmed = name.trim();
      if (!trimmed) throw new ConnectorError("BAD_REQUEST", "Session name is required");
      await this.codex.request("thread/name/set", {
        threadId,
        name: trimmed,
      });
      const updated: SessionSummary = {
        ...session,
        name: trimmed,
        updatedAt: Date.now(),
      };
      this.sessions.set(threadId, updated);
      this.scheduleRefresh();
      return updated;
    });
  }

  private async currentProviderId(): Promise<string | null> {
    const response = await this.codex.request<{ config?: Record<string, unknown> }>(
      "config/read",
      {},
    );
    return optionalString(optionalRecord(response.config)?.model_provider);
  }

  private buildTurnInput(
    text: string,
    attachments: MessageAttachment[],
  ): Array<Record<string, unknown>> {
    const input: Array<Record<string, unknown>> = [];
    if (text.trim()) input.push({ type: "text", text });
    for (const attachment of attachments) {
      input.push({
        type: "localImage",
        path: this.attachments.resolve(attachment.path),
      });
    }
    return input;
  }

  private async assertImageInputSupported(
    session: SessionSummary,
    settings: EffectiveSessionSettings,
  ): Promise<void> {
    const catalog = await this.runtimeCatalog(settings.modelProvider);
    const modelId = settings.model || session.model || catalog.defaultModel;
    const model = catalog.models.find((entry) => entry.id === modelId);
    if (!model?.inputModalities.includes("image")) {
      throw new ConnectorError(
        "BAD_REQUEST",
        `当前模型${modelId ? ` ${modelId} ` : ""}不支持图片输入；请切换到支持图片的模型，或只发送文字。`,
      );
    }
  }

  async interrupt(threadId: string, turnId: string): Promise<Record<string, never>> {
    await this.codex.request("turn/interrupt", { threadId, turnId });
    if (this.activeTurns.get(threadId) === turnId || !this.activeTurns.has(threadId)) {
      this.markThreadIdle(threadId);
    }
    return {};
  }

  async respondApproval(
    approvalKey: string,
    decision: ApprovalDecision,
  ): Promise<{ ok: true }> {
    const pending = this.approvals.get(approvalKey);
    if (!pending) throw new ConnectorError("NOT_FOUND", "Approval request is no longer pending");

    this.approvals.delete(approvalKey);
    this.approvalsByRpc.delete(String(pending.rpcId));
    const result = this.approvalResponse(pending, decision);
    this.codex.respond(pending.rpcId, result);

    if (decision === "cancel" && pending.view.turnId) {
      void this.interrupt(pending.view.threadId, pending.view.turnId).catch(() => {});
    }

    this.emit("approval.resolved", pending.view.threadId, {
      approvalKey,
      decision,
    });
    return { ok: true };
  }

  handleNotification(method: string, params: Record<string, any>): void {
    const threadId = this.threadIdFrom(params);
    const enriched = threadId && params.item?.type === "userMessage"
      ? { ...params, sender: this.messageSenders.get(threadId, String(params.item.clientId || "")) }
      : params;
    this.emit("codex.notification", threadId, { method, params: enriched });

    if (method === "turn/started") {
      const id = params.turn?.id;
      if (threadId && id) {
        this.markTurnActive(threadId, String(id));
      } else if (threadId) {
        this.clearTurnState(threadId);
      }
      this.scheduleRefresh();
    } else if (method === "turn/completed") {
      if (threadId) this.markThreadIdle(threadId);
      this.scheduleRefresh();
    } else if (method === "thread/status/changed") {
      if (threadId) this.observeThreadStatus(threadId, params.status);
      this.updateStatus(threadId, params.status);
      this.scheduleRefresh();
    } else if (
      method === "thread/started" ||
      method === "thread/name/updated" ||
      method === "thread/archived" ||
      method === "thread/unarchived"
    ) {
      this.scheduleRefresh();
    } else if (method === "serverRequest/resolved") {
      this.resolveServerRequest(params.requestId);
    }
  }

  handleProviderExit(threadIds: string[]): void {
    for (const threadId of threadIds) {
      this.loadedThreads.delete(threadId);
      this.markThreadIdle(threadId);
    }
    this.scheduleRefresh();
  }

  handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, any>,
  ): void {
    if (!APPROVAL_METHODS.has(method)) {
      this.codex.respondError(
        rpcId,
        -32601,
        `Request method is not supported by Codex Remote: ${method}`,
      );
      return;
    }

    const key = randomUUID();
    const view = this.approvalView(key, method, params);
    const pending: PendingApproval = { rpcId, key, method, params, view };
    this.approvals.set(key, pending);
    this.approvalsByRpc.set(String(rpcId), pending);
    this.emit("approval.requested", view.threadId, view);
  }

  private async loadSessions(): Promise<SessionSummary[]> {
    const sessions: SessionSummary[] = [];
    let cursor: string | null | undefined = null;
    for (let page = 0; page < 20 && sessions.length < 1000; page += 1) {
      const response: {
        data: RawThread[];
        nextCursor?: string | null;
      } = await this.codex.request("thread/list", {
        limit: 100,
        cursor: cursor || undefined,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
      for (const thread of response.data) sessions.push(this.normalizeSession(thread));
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    return sessions;
  }

  private normalizeSession(thread: RawThread): SessionSummary {
    const model = firstString(thread, [
      "model",
      "settings.model",
      "threadSettings.model",
      "turnStartParams.model",
      "latestTurnStartParams.model",
      "collaborationMode.settings.model",
      "collaboration_mode.settings.model",
    ]);
    const reasoningEffort = firstString(thread, [
      "reasoningEffort",
      "reasoning_effort",
      "effort",
      "settings.reasoningEffort",
      "settings.reasoning_effort",
      "settings.effort",
      "threadSettings.reasoningEffort",
      "threadSettings.reasoning_effort",
      "threadSettings.effort",
      "turnStartParams.reasoningEffort",
      "turnStartParams.reasoning_effort",
      "turnStartParams.effort",
      "latestTurnStartParams.reasoningEffort",
      "latestTurnStartParams.reasoning_effort",
      "latestTurnStartParams.effort",
      "collaborationMode.settings.reasoning_effort",
      "collaborationMode.settings.reasoningEffort",
      "collaboration_mode.settings.reasoning_effort",
      "collaboration_mode.settings.reasoningEffort",
    ]);
    return {
      deviceId: this.deviceId,
      threadId: String(thread.id),
      name: thread.name == null ? null : String(thread.name),
      preview: String(thread.preview || ""),
      cwd: String(thread.cwd || ""),
      createdAt: Number(thread.createdAt || 0),
      updatedAt: Number(thread.updatedAt || 0),
      status:
        thread.status && typeof thread.status === "object"
          ? { ...thread.status, type: String(thread.status.type || "idle") }
          : { type: "idle" },
      model,
      modelProvider:
        firstString(thread, [
          "modelProvider",
          "model_provider",
          "settings.modelProvider",
          "threadSettings.modelProvider",
          "latestTurnStartParams.modelProvider",
        ]) || "unknown",
      reasoningEffort,
      source: thread.source,
    };
  }

  private withSender(threadId: string, entry: CodexItemEntry): CodexItemEntry {
    if (entry.item?.type !== "userMessage") return entry;
    const sender = this.messageSenders.get(threadId, String(entry.item.clientId || ""));
    return sender ? { ...entry, sender } : entry;
  }

  private async readThread(threadId: string): Promise<RawThread> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const read = await this.codex.request<{ thread: RawThread }>("thread/read", {
          threadId,
          includeTurns: false,
        });
        return read.thread;
      } catch (error) {
        const delay = THREAD_READ_RETRY_DELAYS_MS[attempt];
        if (!isTransientThreadReadError(error) || delay === undefined) throw error;
        await sleep(delay);
      }
    }
  }

  private async ensureSession(threadId: string): Promise<SessionSummary> {
    const cached = this.sessions.get(threadId);
    if (cached) return cached;
    const thread = await this.readThread(threadId);
    const session = this.normalizeSession(thread);
    this.sessions.set(threadId, session);
    this.observeThreadStatus(threadId, session.status);
    return session;
  }

  private async resumeThread(
    threadId: string,
    cwd: string,
    settings: EffectiveSessionSettings,
    priorModel?: string | null,
  ): Promise<void> {
    const permissions = PERMISSION_SETTINGS[settings.permissionMode];
    try {
      const response = await this.codex.request<{ thread?: RawThread }>("thread/resume", {
        threadId,
        cwd,
        excludeTurns: true,
        model: settings.model || (settings.modelProvider ? priorModel || undefined : undefined),
        ...(settings.modelProvider ? { modelProvider: settings.modelProvider } : {}),
        ...permissions,
      });
      if (response.thread) {
        this.assertThreadProvider(
          settings.modelProvider,
          this.normalizeSession(response.thread).modelProvider,
        );
        this.observeThreadStatus(threadId, response.thread.status);
      }
      this.loadedThreads.add(threadId);
    } catch (error) {
      if (isWriterConflict(error)) throw new ConnectorError("FORBIDDEN", SESSION_BUSY_MESSAGE);
      throw error;
    }
  }

  private assertThreadProvider(expected: string | undefined, actual: string): void {
    if (expected && expected !== actual) {
      throw new ConnectorError(
        "BAD_REQUEST",
        `Codex selected provider ${actual} instead of ${expected}. Check the installed app-server version and provider configuration.`,
      );
    }
  }

  async runtimeCatalog(modelProvider?: string): Promise<RuntimeCatalog> {
    const managed = this.modelConfig?.runtimeCatalog(modelProvider);
    if (managed) return managed;
    if (this.catalogCache && this.catalogCache.expiresAt > Date.now()) {
      return this.catalogCache.value;
    }
    if (this.catalogInFlight) return this.catalogInFlight;

    this.catalogInFlight = this.loadRuntimeCatalog();
    try {
      const value = await this.catalogInFlight;
      this.catalogCache = { value, expiresAt: Date.now() + 60_000 };
      return value;
    } finally {
      this.catalogInFlight = null;
    }
  }

  async nativeModelConfig(): Promise<NativeModelConfig | null> {
    const response = await this.codex.request<{
      config?: Record<string, any>;
    }>("config/read", {});
    const config = optionalRecord(response?.config);
    if (!config) return null;

    const providerId = optionalString(config.model_provider);
    const providers = optionalRecord(config.model_providers);
    const provider = providerId ? optionalRecord(providers?.[providerId]) : null;
    const envKey = optionalString(provider?.env_key);
    const codexHome = path.resolve(
      process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    );

    return {
      model: optionalString(config.model),
      providerId,
      providerName: optionalString(provider?.name) || providerId,
      baseUrl: optionalString(provider?.base_url),
      wireApi: optionalString(provider?.wire_api),
      envKey,
      apiKeyConfigured: Boolean(envKey && process.env[envKey]),
      configPath: path.join(codexHome, "config.toml"),
      catalogPath: optionalString(config.model_catalog_json),
    };
  }

  async restartCodex(): Promise<void> {
    if (this.restartInFlight) return this.restartInFlight;
    this.restartInFlight = (async () => {
      this.catalogCache = null;
      this.catalogInFlight = null;
      this.refreshInFlight = null;
      this.loadedThreads.clear();
      this.activeTurns.clear();
      this.idleThreads.clear();
      this.approvals.clear();
      this.approvalsByRpc.clear();
      this.sessions.clear();
      await this.codex.restart();
      await this.refreshAndPublish();
    })();
    try {
      await this.restartInFlight;
    } finally {
      this.restartInFlight = null;
    }
  }

  private async loadRuntimeCatalog(): Promise<RuntimeCatalog> {
    const rawModels: RawModel[] = [];
    let cursor: string | null | undefined = null;
    for (let page = 0; page < 10; page += 1) {
      const response: {
        data: RawModel[];
        nextCursor?: string | null;
      } = await this.codex.request<{
        data: RawModel[];
        nextCursor?: string | null;
      }>("model/list", {
        limit: 100,
        includeHidden: false,
        cursor: cursor || undefined,
      });
      rawModels.push(...(response.data || []));
      cursor = response.nextCursor;
      if (!cursor) break;
    }

    const seen = new Set<string>();
    const models = rawModels.flatMap((rawModel) => {
      const id = String(rawModel.id || rawModel.model || "").trim();
      if (!id || rawModel.hidden === true || seen.has(id)) return [];
      seen.add(id);
      const reasoningEfforts = (Array.isArray(rawModel.supportedReasoningEfforts)
        ? rawModel.supportedReasoningEfforts
        : []
      ).flatMap((option: unknown) => {
        if (typeof option === "string" && option.trim()) {
          return [{ id: option.trim(), description: null }];
        }
        if (!option || typeof option !== "object") return [];
        const value = option as Record<string, unknown>;
        const effortId = String(value.reasoningEffort || value.id || "").trim();
        if (!effortId) return [];
        return [
          {
            id: effortId,
            description: value.description ? String(value.description) : null,
          },
        ];
      });
      const defaultReasoningEffort = rawModel.defaultReasoningEffort
        ? String(rawModel.defaultReasoningEffort)
        : reasoningEfforts[0]?.id || null;
      const rawInputModalities = rawModel.inputModalities ?? rawModel.input_modalities;
      const inputModalities = Array.isArray(rawInputModalities)
        ? rawInputModalities.map(String).filter(Boolean)
        : ["text"];
      const contextWindow = positiveInteger(
        rawModel.contextWindow ?? rawModel.context_window,
      );
      const maxContextWindow = positiveInteger(
        rawModel.maxContextWindow ??
          rawModel.max_context_window ??
          rawModel.contextWindow ??
          rawModel.context_window,
      );
      return [
        {
          id,
          displayName: String(rawModel.displayName || rawModel.model || id),
          description: rawModel.description ? String(rawModel.description) : "",
          isDefault: rawModel.isDefault === true,
          inputModalities,
          contextWindow,
          maxContextWindow,
          defaultReasoningEffort,
          reasoningEfforts,
        },
      ];
    });

    const defaultModel = models.find((model) => model.isDefault)?.id || models[0]?.id || null;
    return { models, defaultModel };
  }

  private async resolveSessionSettings(
    input: SessionSettingsInput,
    fallback?: Pick<SessionSummary, "model" | "reasoningEffort" | "modelProvider">,
    requestedProvider?: string,
  ): Promise<EffectiveSessionSettings> {
    const permissionMode = input.permissionMode || "request-approval";
    if (!(permissionMode in PERMISSION_SETTINGS)) {
      throw new ConnectorError("BAD_REQUEST", `Unknown permission mode: ${permissionMode}`);
    }

    const provider = requestedProvider || fallback?.modelProvider || undefined;
    const managed = this.modelConfig?.runtimeCatalog(provider);
    const modelProvider = managed
      ? provider || managed.defaultProviderId
      : undefined;
    if (requestedProvider && !managed) {
      throw new ConnectorError("BAD_REQUEST", `Unknown provider: ${requestedProvider}`);
    }
    if (modelProvider && !managed?.providers?.find(
      (entry) => entry.id === modelProvider && entry.available,
    )) {
      throw new ConnectorError("BAD_REQUEST", `Provider ${modelProvider} needs a configured model and API key`);
    }
    const model = input.model?.trim() || (!fallback ? managed?.defaultModel : null) || undefined;
    const reasoningEffort = input.reasoningEffort?.trim() || undefined;
    if (model || reasoningEffort) {
      const catalog = managed || await this.runtimeCatalog();
      const modelId = model || fallback?.model || undefined;
      const modelInfo = modelId
        ? catalog.models.find((entry) => entry.id === modelId)
        : undefined;
      if (model && !modelInfo) {
        throw new ConnectorError("BAD_REQUEST", `Unknown model: ${model}`);
      }
      if (reasoningEffort) {
        if (!modelId || !modelInfo) {
          throw new ConnectorError(
            "BAD_REQUEST",
            `Cannot select reasoning effort without an available model`,
          );
        }
        if (!modelInfo.reasoningEfforts.some((entry) => entry.id === reasoningEffort)) {
          throw new ConnectorError(
            "BAD_REQUEST",
            `Model ${modelId} does not support reasoning effort: ${reasoningEffort}`,
          );
        }
      }
    }

    return { model, modelProvider, reasoningEffort, permissionMode };
  }

  private async detectActiveTurn(threadId: string): Promise<ActiveTurnProbe> {
    const thread = await this.readThread(threadId);
    if (thread.status?.type !== "active") {
      this.markThreadIdle(threadId);
      return { status: "idle" };
    }
    try {
      const turns = await this.codex.request<{ data: RawTurn[] }>("thread/turns/list", {
        threadId,
        limit: 5,
        sortDirection: "desc",
      });
      const turn = turns.data.find((entry) =>
        ["inProgress", "in_progress", "active"].includes(String(entry.status)),
      );
      if (turn?.id) {
        const turnId = String(turn.id);
        this.markTurnActive(threadId, turnId);
        return { status: "active", turnId };
      }
    } catch {
      return { status: "unknown" };
    }
    return { status: "unknown" };
  }

  private async resolveActiveTurnId(threadId: string): Promise<string | null> {
    const activeTurnId = this.activeTurns.get(threadId);
    if (activeTurnId) return activeTurnId;
    if (this.idleThreads.has(threadId)) return null;
    const probe = await this.detectActiveTurn(threadId);
    return probe.status === "active" ? probe.turnId : null;
  }

  private markTurnActive(threadId: string, turnId: string): void {
    this.activeTurns.set(threadId, turnId);
    this.idleThreads.delete(threadId);
  }

  private markThreadIdle(threadId: string): void {
    this.activeTurns.delete(threadId);
    this.idleThreads.add(threadId);
    this.onThreadIdle(threadId);
  }

  private clearTurnState(threadId: string): void {
    this.activeTurns.delete(threadId);
    this.idleThreads.delete(threadId);
  }

  private observeThreadStatus(threadId: string, status: unknown): void {
    const type =
      status && typeof status === "object"
        ? String((status as Record<string, unknown>).type || "")
        : "";
    if (type === "idle") {
      this.markThreadIdle(threadId);
    } else if (type === "active") {
      this.idleThreads.delete(threadId);
    } else if (type === "notLoaded" || type === "systemError") {
      this.clearTurnState(threadId);
    }
  }

  private updateStatus(threadId: string | null, status: unknown): void {
    if (!threadId) return;
    const session = this.sessions.get(threadId);
    if (!session) return;
    if (status && typeof status === "object") {
      this.sessions.set(threadId, {
        ...session,
        status: {
          ...(status as Record<string, unknown>),
          type: String((status as Record<string, unknown>).type || "idle"),
        } as SessionSummary["status"],
      });
    }
  }

  private resolveServerRequest(requestId: unknown): void {
    const pending = this.approvalsByRpc.get(String(requestId));
    if (!pending) return;
    this.approvals.delete(pending.key);
    this.approvalsByRpc.delete(String(requestId));
    this.emit("approval.resolved", pending.view.threadId, {
      approvalKey: pending.key,
      decision: "resolvedElsewhere",
    });
  }

  private approvalView(
    approvalKey: string,
    method: string,
    params: Record<string, any>,
  ): ApprovalView {
    const command = Array.isArray(params.command)
      ? params.command.join(" ")
      : params.command == null
        ? null
        : String(params.command);
    const kind = method.includes("command")
      ? "command"
      : method.includes("fileChange") || method.includes("Patch")
        ? "fileChange"
        : method.includes("permissions")
          ? "permissions"
          : "approval";
    return {
      approvalKey,
      method,
      kind,
      threadId: String(params.threadId || params.conversationId || ""),
      turnId: params.turnId ? String(params.turnId) : null,
      itemId: params.itemId || params.callId ? String(params.itemId || params.callId) : null,
      title:
        kind === "command"
          ? "Command approval"
          : kind === "fileChange"
            ? "File change approval"
            : kind === "permissions"
              ? "Permission request"
              : "Approval required",
      command,
      cwd: params.cwd ? String(params.cwd) : null,
      reason: params.reason ? String(params.reason) : null,
      grantRoot: params.grantRoot ? String(params.grantRoot) : null,
      permissions: params.permissions ?? null,
      proposedExecpolicyAmendment: params.proposedExecpolicyAmendment || null,
      startedAtMs: Number(params.startedAtMs || Date.now()),
    };
  }

  private approvalResponse(
    pending: PendingApproval,
    decision: ApprovalDecision,
  ): Record<string, unknown> {
    if (pending.method === "item/permissions/requestApproval") {
      if (decision === "accept" || decision === "acceptForSession") {
        return {
          permissions: pending.params.permissions || {},
          scope: decision === "acceptForSession" ? "session" : "turn",
        };
      }
      return { permissions: { fileSystem: null, network: null }, scope: "turn" };
    }

    if (pending.method === "execCommandApproval" || pending.method === "applyPatchApproval") {
      if (decision === "accept") return { decision: "approved" };
      if (decision === "acceptForSession") return { decision: "approved_for_session" };
      if (decision === "cancel") return { decision: "abort" };
      return { decision: { denied: { rejection: "Denied by remote user" } } };
    }

    return { decision };
  }

  private emit(kind: string, threadId: string | null, payload: unknown): void {
    this.onEvent({
      eventId: randomUUID(),
      threadId: threadId || null,
      kind,
      at: Date.now(),
      payload,
    });
  }

  private threadIdFrom(params: Record<string, any>): string | null {
    const value = params.threadId || params.thread?.id || params.conversationId;
    return value ? String(value) : null;
  }

  private withThreadLock<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(threadId) || Promise.resolve();
    const next = previous.then(operation, operation);
    this.locks.set(
      threadId,
      next.catch(() => undefined),
    );
    return next;
  }
}
