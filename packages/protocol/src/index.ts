import { z } from "zod";
import {
  APPROVAL_DECISIONS,
  CLIENT_REQUEST_METHODS,
  PERMISSION_MODES,
} from "./constants.js";
import type { ClientRequestMethod } from "./constants.js";

export {
  APPROVAL_DECISIONS,
  CLIENT_REQUEST_METHODS,
  PERMISSION_MODES,
} from "./constants.js";
export type {
  ApprovalDecision,
  ClientRequestMethod,
  PermissionMode,
} from "./constants.js";

export type ReasoningEffortOption = {
  id: string;
  description?: string | null;
};

export type RuntimeModel = {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  inputModalities: string[];
  contextWindow: number | null;
  maxContextWindow: number | null;
  defaultReasoningEffort: string | null;
  reasoningEfforts: ReasoningEffortOption[];
};

export type RuntimeCatalog = {
  models: RuntimeModel[];
  defaultModel: string | null;
  providers?: { id: string; name: string; available: boolean }[];
  defaultProviderId?: string;
};

export type ModelWireApi = "responses" | "chat";

export type ManagedReasoningEffort = {
  id: string;
  description: string | null;
};

export type ManagedModel = {
  id: string;
  displayName: string;
  description: string;
  contextWindow: number;
  maxContextWindow: number;
  inputModalities: string[];
  defaultReasoningEffort: string | null;
  reasoningEfforts: ManagedReasoningEffort[];
};

export type ManagedProvider = {
  id: string;
  name: string;
  baseUrl: string;
  wireApi: ModelWireApi;
  envKey: string;
  apiKeyConfigured: boolean;
  models: ManagedModel[];
};

export type ManagedModelConfig = {
  enabled: boolean;
  activeProviderId: string | null;
  activeModelId: string | null;
  providers: ManagedProvider[];
  configPath: string;
  catalogPath: string;
  updatedAt: number | null;
  native?: NativeModelConfig | null;
};

export type NativeModelConfig = {
  model: string | null;
  providerId: string | null;
  providerName: string | null;
  baseUrl: string | null;
  wireApi: string | null;
  envKey: string | null;
  apiKeyConfigured: boolean;
  configPath: string;
  catalogPath: string | null;
};

export type ManagedProviderInput = Omit<ManagedProvider, "apiKeyConfigured"> & {
  apiKey?: string;
  clearApiKey?: boolean;
};

export type ManagedModelConfigInput = Pick<
  ManagedModelConfig,
  "enabled" | "activeProviderId" | "activeModelId"
> & {
  providers: ManagedProviderInput[];
};

export type UsageTokenBreakdown = {
  inputTokens: number;
  freshInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
};

export type UsageSummary = UsageTokenBreakdown & {
  requestCount: number;
  sessionCount: number;
  cacheHitRate: number;
  estimatedCostUsd: string | null;
  pricedRequestCount: number;
  unpricedRequestCount: number;
  unpricedTokens: number;
};

export type UsageDailyStat = UsageTokenBreakdown & {
  date: string;
  requestCount: number;
  estimatedCostUsd: string | null;
  pricedRequestCount: number;
  unpricedRequestCount: number;
};

export type UsageModelStat = UsageTokenBreakdown & {
  model: string;
  displayName: string;
  provider: string;
  requestCount: number;
  sessionCount: number;
  cacheHitRate: number;
  estimatedCostUsd: string | null;
  pricedRequestCount: number;
  unpricedRequestCount: number;
  pricingSource: "built-in" | "cc-switch" | "override" | "unpriced";
};

export type UsageProviderStat = UsageTokenBreakdown & {
  provider: string;
  requestCount: number;
  sessionCount: number;
  modelCount: number;
  cacheHitRate: number;
  estimatedCostUsd: string | null;
  pricedRequestCount: number;
  unpricedRequestCount: number;
};

export type UsageProjectStat = UsageTokenBreakdown & {
  cwd: string;
  requestCount: number;
  estimatedCostUsd: string | null;
  unpricedRequestCount: number;
};

export type UsageRecentRequest = UsageTokenBreakdown & {
  at: number;
  sessionId: string;
  model: string;
  provider: string;
  cwd: string;
  estimatedCostUsd: string | null;
};

export type UsageQueryResult = {
  generatedAt: number;
  range: { from: number; to: number };
  scannedFiles: number;
  parseErrors: number;
  pricingConfigPath: string;
  summary: UsageSummary;
  daily: UsageDailyStat[];
  models: UsageModelStat[];
  providers: UsageProviderStat[];
  projects: UsageProjectStat[];
  recent: UsageRecentRequest[];
  notes: string[];
};

export type MessageAttachment = {
  path: string;
  name: string;
  mediaType: string;
  size: number;
};

export type UploadedAttachment = MessageAttachment & {
  dataBase64: string;
};

export type SessionStatus = {
  type: "notLoaded" | "idle" | "systemError" | "active" | string;
  activeFlags?: string[];
};

export type SessionSummary = {
  deviceId: string;
  deviceName?: string | null;
  threadId: string;
  name: string | null;
  preview: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  model: string | null;
  modelProvider: string;
  reasoningEffort?: string | null;
  source: unknown;
  archived?: boolean;
  archivedAt?: number | null;
  ownerUserId?: string | null;
  ownerName?: string | null;
  permission?: AccessPermission;
};

export type AccessPermission = "view" | "control";

export type UserRole = "admin" | "member";

export type UserSummary = {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  createdAt: number;
  disabledAt: number | null;
};

export type PluginActionKind = "read" | "control";

export type PluginActionManifest = {
  id: string;
  name: string;
  description: string;
  kind: PluginActionKind;
};

export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  description: string;
  actions: PluginActionManifest[];
  minConnectorVersion?: string;
  requirements?: {
    workspaceFiles?: string[];
  };
};

export type PluginCatalogEntry = PluginManifest & {
  available: boolean;
  installed: boolean;
  installedVersion?: string | null;
  updateAvailable?: boolean;
  compatible?: boolean;
  reason?: string | null;
};

export type TerminalView = {
  terminalId: string;
  threadId: string;
  label: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  status: "running" | "exited";
  exitCode: number | null;
  createdAt: number;
};

export type TerminalSnapshot = {
  terminal: TerminalView;
  dataBase64: string;
  seq: number;
  replayFromSeq: number;
};

export type TerminalStreamEvent = {
  terminalId: string;
  threadId: string;
  deviceId?: string;
  event:
    | {
        kind: "output";
        dataBase64: string;
        seq: number;
        at: number;
      }
    | {
        kind: "exit";
        exitCode: number | null;
        signal: number | null;
        seq: number;
        at: number;
      }
    | {
        kind: "closed";
        seq: number;
        at: number;
      };
};

export type JobKind = "command" | "subagent";

export type JobStatus = "running" | "succeeded" | "failed" | "killed";

export type JobView = {
  jobId: string;
  threadId: string;
  kind: JobKind;
  label: string;
  status: JobStatus;
  cwd: string;
  input: string;
  provider: string | null;
  model: string | null;
  reasoningEffort: string | null;
  writeAccess: boolean;
  exitCode: number | null;
  error: string | null;
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
  updatedAt: number;
  outputSize: number;
};

export type JobSnapshot = {
  job: JobView;
  output: string;
  seq: number;
};

export type JobStreamEvent = {
  jobId: string;
  threadId: string;
  deviceId?: string;
  event:
    | {
        kind: "output";
        dataBase64: string;
        seq: number;
        at: number;
      }
    | {
        kind: "settled";
        job: JobView;
        seq: number;
        at: number;
      };
};

export type ConnectorUpdateStatus =
  | "downloading"
  | "verifying"
  | "preflight"
  | "activating"
  | "waiting-health"
  | "healthy"
  | "failed"
  | "rolled-back";

export type ConnectorUpdateState = {
  attemptId: string;
  status: ConnectorUpdateStatus;
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: number;
  updatedAt: number;
  error?: string | null;
  message?: string | null;
};

export type DeviceSummary = {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  online: boolean;
  ownerUserId?: string | null;
  ownerName?: string | null;
  permission?: AccessPermission | "owner";
  connectorVersion?: string | null;
  connectorCommit?: string | null;
  connectorBuildTime?: string | null;
  connectorProtocolVersion?: number | null;
  connectorInstallMode?: "installer" | "source" | null;
  connectorUpdateAvailable?: boolean;
  connectorLatestVersion?: string | null;
  connectorCanSelfUpdate?: boolean;
  connectorUpdating?: boolean;
  connectorUpdateStartedAt?: number | null;
  connectorUpdateState?: ConnectorUpdateState | null;
};

export type MessageSender = {
  userId: string;
  displayName: string;
};

export type CodexItemEntry = {
  turnId: string;
  item: Record<string, unknown>;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
  sender?: MessageSender | null;
};

export type HandoffArtifact = {
  path: string;
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  dataBase64: string;
};

export type HandoffTranscriptEntry = {
  turnId: string;
  itemId: string;
  type: string;
  text: string;
  sender?: MessageSender | null;
  at?: number | null;
};

export type HandoffBundle = {
  schemaVersion: 1;
  handoffId: string;
  createdAt: number;
  note: string;
  source: {
    deviceId: string;
    deviceName?: string | null;
    threadId: string;
    sessionName: string;
    cwd: string;
    userId: string;
    displayName: string;
  };
  session: SessionSummary;
  transcript: HandoffTranscriptEntry[];
  artifacts: HandoffArtifact[];
  handoffMarkdown: string;
};

export type HandoffStatus =
  | "pending"
  | "accepted"
  | "completed"
  | "declined"
  | "failed";

export type HandoffSummary = {
  id: string;
  sourceUserId: string;
  sourceDisplayName: string;
  sourceDeviceId: string;
  sourceDeviceName: string | null;
  sourceThreadId: string;
  sourceSessionName: string | null;
  targetUserId: string;
  targetDisplayName: string;
  note: string;
  status: HandoffStatus;
  bundleBytes: number;
  targetDeviceId: string | null;
  targetDeviceName: string | null;
  targetThreadId: string | null;
  error: string | null;
  createdAt: number;
  acceptedAt: number | null;
  completedAt: number | null;
};

export type WorkspaceFileContent = {
  path: string;
  name: string;
  size: number;
  text: string;
  truncated: boolean;
  mimeType: string;
};

export type HistoryResult = {
  session: SessionSummary;
  items: CodexItemEntry[];
  turns: Record<string, unknown>[];
  approvals?: ApprovalView[];
  nextCursor?: string | null;
};

export type MessageSendResult = {
  turn: Record<string, unknown>;
  threadId: string;
  session: SessionSummary;
};

export type ApprovalView = {
  approvalKey: string;
  method: string;
  kind: string;
  threadId: string;
  turnId: string | null;
  itemId: string | null;
  title: string;
  command: string | null;
  cwd: string | null;
  reason: string | null;
  grantRoot: string | null;
  permissions: unknown;
  proposedExecpolicyAmendment: string[] | null;
  startedAtMs: number;
};

export type RelayEvent = {
  eventId: string;
  deviceId?: string;
  threadId: string | null;
  kind: string;
  at: number;
  payload: unknown;
};

export type StoredRelayEvent = RelayEvent & {
  deviceId: string;
  seq: number;
  receivedAt: number;
};

export type LiveRelayEvent = RelayEvent & {
  deviceId: string;
  receivedAt: number;
};

export type RelayClientEvent = StoredRelayEvent | LiveRelayEvent;

export type RelayError = {
  code:
    | "BAD_REQUEST"
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "CONNECTOR_OFFLINE"
    | "TIMEOUT"
    | "INTERNAL";
  message: string;
};

export const ClientRequestSchema = z
  .object({
    type: z.literal("request"),
    id: z.string().min(1).max(128),
    method: z.enum(CLIENT_REQUEST_METHODS),
    params: z.record(z.unknown()).default({}),
    deviceId: z.string().min(1).optional(),
  })
  .passthrough();

export const ApprovalDecisionSchema = z.enum(APPROVAL_DECISIONS);
export const PermissionModeSchema = z.enum(PERMISSION_MODES);

export const RuntimeCatalogSchema = z.object({
  models: z.array(
    z.object({
      id: z.string().min(1),
      displayName: z.string().min(1),
      description: z.string(),
      isDefault: z.boolean(),
      inputModalities: z.array(z.string()).default(["text"]),
      contextWindow: z.number().int().positive().nullable().default(null),
      maxContextWindow: z.number().int().positive().nullable().default(null),
      defaultReasoningEffort: z.string().min(1).nullable(),
      reasoningEfforts: z.array(
        z.object({
          id: z.string().min(1),
          description: z.string().nullable().optional(),
        }),
      ),
    }),
  ),
  defaultModel: z.string().min(1).nullable(),
});

export const SessionSummarySchema = z
  .object({
    deviceId: z.string().min(1),
    threadId: z.string().min(1),
    name: z.string().nullable(),
    preview: z.string(),
    cwd: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
    status: z
      .object({
        type: z.string(),
        activeFlags: z.array(z.string()).optional(),
      })
      .passthrough(),
    model: z.string().nullable(),
    modelProvider: z.string(),
    reasoningEffort: z.string().nullable().optional(),
    source: z.unknown(),
    archived: z.boolean().optional(),
    archivedAt: z.number().nullable().optional(),
  })
  .passthrough();

export const TerminalViewSchema = z.object({
  terminalId: z.string().min(1),
  threadId: z.string().min(1),
  label: z.string().min(1),
  cwd: z.string(),
  shell: z.string(),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
  status: z.enum(["running", "exited"]),
  exitCode: z.number().int().nullable(),
  createdAt: z.number(),
});

export const TerminalStreamEventSchema = z.object({
  terminalId: z.string().min(1),
  threadId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
  event: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("output"),
      dataBase64: z.string(),
      seq: z.number().int().min(0),
      at: z.number(),
    }),
    z.object({
      kind: z.literal("exit"),
      exitCode: z.number().int().nullable(),
      signal: z.number().int().nullable(),
      seq: z.number().int().min(0),
      at: z.number(),
    }),
    z.object({
      kind: z.literal("closed"),
      seq: z.number().int().min(0),
      at: z.number(),
    }),
  ]),
});

export const JobViewSchema = z.object({
  jobId: z.string().min(1),
  threadId: z.string().min(1),
  kind: z.enum(["command", "subagent"]),
  label: z.string().min(1),
  status: z.enum(["running", "succeeded", "failed", "killed"]),
  cwd: z.string(),
  input: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  writeAccess: z.boolean(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  updatedAt: z.number(),
  outputSize: z.number().int().min(0),
});

export const JobStreamEventSchema = z.object({
  jobId: z.string().min(1),
  threadId: z.string().min(1),
  deviceId: z.string().min(1).optional(),
  event: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("output"),
      dataBase64: z.string(),
      seq: z.number().int().min(0),
      at: z.number(),
    }),
    z.object({
      kind: z.literal("settled"),
      job: JobViewSchema,
      seq: z.number().int().min(0),
      at: z.number(),
    }),
  ]),
});

export const RelayEventSchema = z
  .object({
    eventId: z.string().min(1).max(200),
    threadId: z.string().nullable(),
    kind: z.string().min(1).max(200),
    at: z.number(),
    payload: z.unknown(),
  })
  .passthrough();

export const ConnectorUpdateStateSchema = z.object({
  attemptId: z.string().min(1).max(200),
  status: z.enum([
    "downloading",
    "verifying",
    "preflight",
    "activating",
    "waiting-health",
    "healthy",
    "failed",
    "rolled-back",
  ]),
  fromVersion: z.string().max(100).nullable(),
  toVersion: z.string().max(100).nullable(),
  startedAt: z.number(),
  updatedAt: z.number(),
  error: z.string().max(8_000).nullable().optional(),
  message: z.string().max(8_000).nullable().optional(),
});

export const ConnectorMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    deviceName: z.string().max(200).optional(),
    connectorVersion: z.string().max(100).optional(),
    connectorCommit: z.string().max(100).optional(),
    connectorBuildTime: z.string().max(100).optional(),
    connectorProtocolVersion: z.number().int().positive().optional(),
    connectorInstallMode: z.enum(["installer", "source"]).optional(),
    connectorUpdateState: ConnectorUpdateStateSchema.optional(),
  }),
  z.object({
    type: z.literal("connector.update-state"),
    state: ConnectorUpdateStateSchema,
  }),
  z.object({
    type: z.literal("sessions"),
    sessions: z.array(SessionSummarySchema),
  }),
  z.object({
    type: z.literal("event"),
    event: RelayEventSchema,
  }),
  z.object({
    type: z.literal("terminal"),
    terminal: TerminalStreamEventSchema,
  }),
  z.object({
    type: z.literal("job"),
    job: JobStreamEventSchema,
  }),
  z.object({
    type: z.literal("response"),
    id: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
      })
      .optional(),
  }),
]);

export const ManagedModelConfigInputSchema = z
  .object({
    enabled: z.boolean(),
    activeProviderId: z.string().min(1).max(80).nullable(),
    activeModelId: z.string().min(1).max(200).nullable(),
    providers: z
      .array(
        z.object({
          id: z
            .string()
            .min(1)
            .max(80)
            .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "Invalid provider id"),
          name: z.string().min(1).max(120),
          baseUrl: z.string().url().max(2048),
          wireApi: z.enum(["responses", "chat"]),
          envKey: z
            .string()
            .min(1)
            .max(120)
            .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name"),
          apiKey: z.string().max(20_000).optional(),
          clearApiKey: z.boolean().optional(),
          models: z
            .array(
              z.object({
                id: z.string().min(1).max(200),
                displayName: z.string().min(1).max(200),
                description: z.string().max(2000).default(""),
                contextWindow: z.number().int().positive().max(100_000_000),
                maxContextWindow: z.number().int().positive().max(100_000_000),
                inputModalities: z
                  .array(z.enum(["text", "image"]))
                  .min(1)
                  .max(2)
                  .default(["text"]),
                defaultReasoningEffort: z.string().min(1).max(80).nullable(),
                reasoningEfforts: z
                  .array(
                    z.object({
                      id: z.string().min(1).max(80),
                      description: z.string().max(500).nullable(),
                    }),
                  )
                  .max(20)
                  .default([]),
              }),
            )
            .min(1)
            .max(100),
        }),
      )
      .max(20),
  })
  .superRefine((value, context) => {
    const providerIds = new Set<string>();
    for (const [providerIndex, provider] of value.providers.entries()) {
      if (providerIds.has(provider.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate provider id: ${provider.id}`,
          path: ["providers", providerIndex, "id"],
        });
      }
      providerIds.add(provider.id);
      const modelIds = new Set<string>();
      for (const [modelIndex, model] of provider.models.entries()) {
        if (modelIds.has(model.id)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Duplicate model id: ${model.id}`,
            path: ["providers", providerIndex, "models", modelIndex, "id"],
          });
        }
        modelIds.add(model.id);
        if (
          model.maxContextWindow < model.contextWindow
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Max context window cannot be smaller than context window",
            path: [
              "providers",
              providerIndex,
              "models",
              modelIndex,
              "maxContextWindow",
            ],
          });
        }
        if (
          model.defaultReasoningEffort &&
          !model.reasoningEfforts.some(
            (effort) => effort.id === model.defaultReasoningEffort,
          )
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Default reasoning effort must be one of the model efforts",
            path: [
              "providers",
              providerIndex,
              "models",
              modelIndex,
              "defaultReasoningEffort",
            ],
          });
        }
      }
      if (value.enabled && value.activeProviderId === provider.id) {
        if (!modelIds.has(value.activeModelId || "")) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Active model must exist in the active provider",
            path: ["activeModelId"],
          });
        }
      }
    }
    if (
      value.enabled &&
      !value.providers.some((provider) => provider.id === value.activeProviderId)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Active provider must exist",
        path: ["activeProviderId"],
      });
    }
  });

export const ClientRequestParamsSchema = {
  "sessions.list": z.object({}).passthrough(),
  "session.history": z.object({
    threadId: z.string().min(1),
    limit: z.number().int().min(1).max(2000).optional(),
    cursor: z.string().min(1).max(10_000).optional(),
  }),
  "session.create": z.object({
    cwd: z.string().min(1),
    prompt: z.string().max(200_000).optional(),
    modelProvider: z.string().trim().min(1).max(80).optional(),
    model: z.string().max(200).optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    permissionMode: PermissionModeSchema.optional(),
  }),
  "session.settings": z.object({
    threadId: z.string().min(1),
    model: z.string().max(200).optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    permissionMode: PermissionModeSchema.optional(),
  }),
  "session.rename": z.object({
    threadId: z.string().min(1),
    name: z.string().trim().min(1).max(200),
  }),
  "session.archive": z.object({
    threadId: z.string().min(1),
    archived: z.boolean(),
  }),
  "connector.update": z.object({}).passthrough(),
  "attachment.upload": z.object({
    name: z.string().min(1).max(240),
    mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    dataBase64: z
      .string()
      .min(1)
      .max(16_000_000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }),
  "attachment.read": z.object({
    path: z.string().min(1).max(4096),
  }),
  "file.read": z.object({
    path: z.string().min(1).max(4096),
  }),
  "file.open": z.object({
    path: z.string().min(1).max(4096),
  }),
  "handoff.export": z.object({
    threadId: z.string().min(1),
    note: z.string().max(20_000).default(""),
  }),
  "handoff.import": z.object({
    bundle: z.record(z.unknown()),
    cwd: z.string().min(1).max(4096).optional(),
  }),
  "message.send": z.object({
    threadId: z.string().min(1),
    text: z.string().max(200_000).default(""),
    clientMessageId: z.string().min(1).max(200),
    attachments: z
      .array(
        z.object({
          path: z.string().min(1).max(4096),
          name: z.string().min(1).max(240),
          mediaType: z.string().min(1).max(100).regex(/^image\//),
          size: z.number().int().min(0).max(20_000_000).optional(),
        }),
      )
      .max(6)
      .optional(),
    model: z.string().max(200).optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    permissionMode: PermissionModeSchema.optional(),
  }).superRefine((value, context) => {
    if (!value.text.trim() && !(value.attachments?.length)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Message text or an attachment is required",
        path: ["text"],
      });
    }
  }),
  "turn.interrupt": z.object({
    threadId: z.string().min(1),
    turnId: z.string().min(1),
  }),
  "approval.respond": z.object({
    approvalKey: z.string().min(1),
    decision: ApprovalDecisionSchema,
    threadId: z.string().min(1).optional(),
  }),
  "runtime.catalog": z.object({
    modelProvider: z.string().trim().min(1).max(80).optional(),
  }),
  "model.config.get": z.object({}).passthrough(),
  "model.config.save": ManagedModelConfigInputSchema,
  "usage.query": z.object({
    from: z.number().int().min(0).optional(),
    to: z.number().int().min(1).optional(),
    model: z.string().min(1).max(200).optional(),
    cwd: z.string().min(1).max(4096).optional(),
  }).passthrough(),
  "terminal.list": z.object({
    threadId: z.string().min(1),
  }),
  "terminal.create": z.object({
    threadId: z.string().min(1),
    cols: z.number().int().min(20).max(400).default(80),
    rows: z.number().int().min(5).max(200).default(24),
    label: z.string().min(1).max(80).optional(),
  }),
  "terminal.snapshot": z.object({
    terminalId: z.string().min(1),
    threadId: z.string().min(1).optional(),
  }),
  "terminal.write": z.object({
    terminalId: z.string().min(1),
    dataBase64: z.string().min(1).max(2_000_000),
    threadId: z.string().min(1).optional(),
  }),
  "terminal.resize": z.object({
    terminalId: z.string().min(1),
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(200),
    threadId: z.string().min(1).optional(),
  }),
  "terminal.rename": z.object({
    terminalId: z.string().min(1),
    label: z.string().min(1).max(80),
    threadId: z.string().min(1).optional(),
  }),
  "terminal.close": z.object({
    terminalId: z.string().min(1),
    threadId: z.string().min(1).optional(),
  }),
  "job.list": z.object({
    threadId: z.string().min(1),
  }),
  "job.start": z.object({
    threadId: z.string().min(1),
    kind: z.enum(["command", "subagent"]).default("subagent"),
    label: z.string().trim().min(1).max(120).optional(),
    prompt: z.string().max(200_000).optional(),
    command: z.string().max(200_000).optional(),
    modelProvider: z.string().trim().min(1).max(80).optional(),
    model: z.string().max(200).optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    writeAccess: z.boolean().default(false),
    allowGptUsage: z.boolean().default(false),
  }).superRefine((value, context) => {
    if (value.kind === "subagent" && !value.prompt?.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Subagent jobs require a prompt",
        path: ["prompt"],
      });
    }
    if (value.kind === "command" && !value.command?.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Command jobs require a command",
        path: ["command"],
      });
    }
  }),
  "job.snapshot": z.object({
    jobId: z.string().min(1),
    threadId: z.string().min(1).optional(),
  }),
  "job.kill": z.object({
    jobId: z.string().min(1),
    threadId: z.string().min(1).optional(),
    reason: z.string().max(2_000).optional(),
  }),
  "plugin.list": z.object({}).passthrough(),
  "plugin.install": z.object({
    pluginId: z.string().min(1).max(100),
  }),
  "plugin.uninstall": z.object({
    pluginId: z.string().min(1).max(100),
  }),
  "plugin.invoke": z.object({
    pluginId: z.string().min(1).max(100),
    action: z.string().min(1).max(100),
    input: z.record(z.unknown()).optional(),
  }),
  "ping": z.object({}).passthrough(),
} satisfies Record<ClientRequestMethod, z.ZodTypeAny>;

export type ClientRequest = z.infer<typeof ClientRequestSchema>;

export type ClientResponse = {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: RelayError;
};

export type ServerHello = {
  type: "hello";
  deviceId?: string;
  serverTime: number;
  online?: boolean;
  devices?: DeviceSummary[];
  sessions?: SessionSummary[];
  latestSeq?: number;
};

export type ServerSyncedMessage = {
  type: "synced";
  latestSeq: number;
};

export type ServerSessionsMessage = {
  type: "sessions";
  sessions: SessionSummary[];
};

export type ServerDevicesMessage = {
  type: "devices";
  devices: DeviceSummary[];
};

export type ServerEventMessage = {
  type: "event";
  event: RelayClientEvent;
};

export type ServerTerminalMessage = {
  type: "terminal";
  terminal: TerminalStreamEvent;
};

export type ServerJobMessage = {
  type: "job";
  job: JobStreamEvent;
};

export type ServerPongMessage = {
  type: "pong";
  now: number;
};

export type ServerMessage =
  | ServerHello
  | ServerSessionsMessage
  | ServerDevicesMessage
  | ServerEventMessage
  | ServerTerminalMessage
  | ServerJobMessage
  | ServerPongMessage
  | ClientResponse;

export type ConnectorRequest = {
  type: "request";
  id: string;
  method: ClientRequestMethod;
  params: Record<string, unknown>;
  actor?: {
    userId: string;
    displayName: string;
  };
};

export type ConnectorResponse = {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: RelayError;
};

export function relayError(
  code: RelayError["code"],
  message: string,
): RelayError {
  return { code, message };
}
