import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRightLeft,
  ArrowUp,
  Info,
  ListChecks,
  LoaderCircle,
  Paperclip,
  Pencil,
  Share2,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";
import { PERMISSION_MODES } from "@codex-remote/protocol/constants";
import type {
  ApprovalDecision,
  ApprovalView,
  CodexItemEntry,
  HistoryResult,
  JobView,
  MessageAttachment,
  MessageSendResult,
  MessageSender,
  PermissionMode,
  RelayClientEvent,
  SessionSummary,
  UploadedAttachment,
} from "@codex-remote/protocol";
import { readPreferredModel } from "../modelPreferences";
import type { useRelay } from "../useRelay";
import {
  classNames,
  createId,
  extractUserImages,
  isActiveSession,
  sessionTitle,
  shortPath,
} from "../utils";
import {
  MAX_IMAGES_PER_MESSAGE,
  clipboardImageFiles,
  fileToBase64,
  imageFileName,
  prepareImageForUpload,
  type ComposerImage,
} from "../imageInput";
import { ActivityGroup, isActivityItem } from "./ActivityGroup";
import { ApprovalCard } from "./ApprovalCard";
import {
  ChangeSummaryPill,
  FileChangesSheet,
  summarizeLatestChanges,
} from "./FileChanges";
import { ItemView } from "./ItemView";
import {
  defaultEffortFor,
  effortLabel,
  modelSupportsImages,
  modelLabel,
  permissionLabel,
  RuntimeSettingsBar,
  useRuntimeCatalog,
} from "./RuntimeSettings";

const TerminalPanel = lazy(async () => {
  const module = await import("./TerminalPanel");
  return { default: module.TerminalPanel };
});

const JobsPanel = lazy(async () => {
  const module = await import("./JobsPanel");
  return { default: module.JobsPanel };
});

type ChatViewProps = {
  relay: ReturnType<typeof useRelay>;
  viewer: MessageSender;
  deviceId: string;
  threadId: string;
  deviceName?: string;
  session: SessionSummary | null;
  notice?: string;
  onShare?: () => void;
  onHandoff?: () => void;
  onBack: () => void;
};

type NotificationPayload = {
  method: string;
  params: Record<string, any>;
};

function providerMismatchMessage(text: string): string | null {
  const match = /This chat uses (.+?), but your current provider is (.+?)\. Switch to (.+?) to continue\./i.exec(text);
  if (!match) return null;
  return `该会话使用 Provider「${match[1]}」，当前工作机 Provider 是「${match[2]}」。Codex 不允许在同一会话中切换 Provider；请到模型中心切回「${match[1]}」，或新建会话使用「${match[2]}」。`;
}

function nestedErrorMessage(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return "Codex 请求失败";
  if (value instanceof Error) return nestedErrorMessage(value.message, depth + 1);
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return "Codex 请求失败";
    if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
      try {
        return nestedErrorMessage(JSON.parse(text), depth + 1);
      } catch {
        return providerMismatchMessage(text) || text;
      }
    }
    return providerMismatchMessage(text) || text;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["message", "error", "detail", "cause", "reason", "description"]) {
      if (record[key] != null) {
        const nested = nestedErrorMessage(record[key], depth + 1);
        if (nested && nested !== "[object Object]") return nested;
      }
    }
    try {
      const json = JSON.stringify(value);
      return json && json !== "{}" ? json.slice(0, 4_000) : "Codex 请求失败";
    } catch {
      return "Codex 请求失败";
    }
  }
  return String(value);
}

function itemKey(entry: CodexItemEntry): string {
  const id = String(entry.item?.id || "");
  if (id) return id;
  return `${entry.turnId}:${entry.startedAtMs || ""}:${String(entry.item?.type || "")}`;
}

function mergeLatestItems(
  previous: CodexItemEntry[],
  latest: CodexItemEntry[],
): CodexItemEntry[] {
  const latestByKey = new Map(latest.map((entry) => [itemKey(entry), entry]));
  const latestClientIds = new Set(
    latest
      .map((entry) => String(entry.item?.clientId || ""))
      .filter(Boolean),
  );
  const base = previous.filter((entry) => {
    const local = String(entry.item?.id || "").startsWith("local-");
    const clientId = String(entry.item?.clientId || "");
    return !(local && clientId && latestClientIds.has(clientId));
  });
  const previousKeys = new Set(base.map(itemKey));
  const merged = base.map((entry) => {
    const update = latestByKey.get(itemKey(entry));
    return update ? { ...entry, ...update } : entry;
  });
  for (const entry of latest) {
    if (!previousKeys.has(itemKey(entry))) merged.push(entry);
  }
  return merged;
}

type TimelineRenderGroup =
  | { kind: "item"; entry: CodexItemEntry }
  | { kind: "activity"; key: string; entries: CodexItemEntry[] };

function groupTimelineEntries(entries: CodexItemEntry[]): TimelineRenderGroup[] {
  const groups: TimelineRenderGroup[] = [];
  let activityRun: CodexItemEntry[] = [];

  const flushActivity = () => {
    if (activityRun.length >= 2) {
      groups.push({
        kind: "activity",
        key: `activity:${itemKey(activityRun[0])}`,
        entries: activityRun,
      });
    } else if (activityRun.length === 1) {
      groups.push({ kind: "item", entry: activityRun[0] });
    }
    activityRun = [];
  };

  for (const entry of entries) {
    if (isActivityItem(entry)) {
      activityRun.push(entry);
      continue;
    }
    flushActivity();
    groups.push({ kind: "item", entry });
  }
  flushActivity();
  return groups;
}

function activeTurnFrom(turns: Record<string, unknown>[]): string | null {
  const active = turns.find((turn) =>
    ["inProgress", "in_progress", "active"].includes(String(turn.status)),
  );
  return active?.id ? String(active.id) : null;
}

function draftStorageKey(deviceId: string, threadId: string): string {
  return `codex-remote:draft:${deviceId}:${threadId}`;
}

function readDraft(key: string): string {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeDraft(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Draft persistence is best-effort.
  }
}

type StoredSessionSettings = {
  model?: string;
  reasoningEffort?: string;
  permissionMode?: PermissionMode;
};

function settingsStorageKey(deviceId: string, threadId: string): string {
  return `codex-remote:runtime-settings:${deviceId}:${threadId}`;
}

function readSessionSettings(key: string): StoredSessionSettings {
  try {
    const value = window.localStorage.getItem(key);
    return value ? (JSON.parse(value) as StoredSessionSettings) : {};
  } catch {
    return {};
  }
}

function writeSessionSettings(key: string, value: StoredSessionSettings): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Runtime setting persistence is best-effort.
  }
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.includes(value as PermissionMode);
}

function readTakeoverPreference(): boolean {
  try {
    const value = window.localStorage.getItem("codex-remote:takeover");
    return value === null ? true : value === "1";
  } catch {
    return true;
  }
}

function writeTakeoverPreference(value: boolean): void {
  try {
    window.localStorage.setItem("codex-remote:takeover", value ? "1" : "0");
  } catch {
    // Takeover preference persistence is best-effort.
  }
}

export function ChatView({
  relay,
  viewer,
  deviceId,
  threadId,
  deviceName,
  session,
  notice,
  onShare,
  onHandoff,
  onBack,
}: ChatViewProps) {
  const [items, setItems] = useState<CodexItemEntry[]>([]);
  const [streams, setStreams] = useState<Record<string, string>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [approvals, setApprovals] = useState<ApprovalView[]>([]);
  const [busyApproval, setBusyApproval] = useState<string | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [historySession, setHistorySession] = useState<SessionSummary | null>(null);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const [modelId, setModelId] = useState("");
  const [effortId, setEffortId] = useState("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto-review");
  const [takeover, setTakeover] = useState(readTakeoverPreference);
  const [reviewChangesOpen, setReviewChangesOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [startingBackground, setStartingBackground] = useState(false);
  const [images, setImages] = useState<ComposerImage[]>([]);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const [previewImage, setPreviewImage] = useState<{ src: string; name: string } | null>(null);
  const pendingStreamDeltasRef = useRef(new Map<string, string>());
  const pendingOutputDeltasRef = useRef(new Map<string, string>());
  const deltaFlushTimerRef = useRef<number | null>(null);
  const nearBottomRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef(new Set<string>());
  const loadedImagePathsRef = useRef(new Set<string>());
  const loadingOlderRef = useRef(false);
  const loadingRef = useRef(true);
  const refreshInFlightRef = useRef(false);
  const refreshPendingRef = useRef(false);
  const refreshLatestRef = useRef<() => void>(() => {});
  const syncEpochRef = useRef(relay.syncEpoch);
  const previousRelayStatusRef = useRef(relay.status);
  const connectorOnline = relay.devices.some(
    (device) => device.id === deviceId && device.online,
  );
  const previousConnectorOnlineRef = useRef(connectorOnline);
  const currentThreadRef = useRef({ deviceId, threadId });
  currentThreadRef.current = { deviceId, threadId };
  const currentDraftKey = draftStorageKey(deviceId, threadId);
  const currentSettingsKey = settingsStorageKey(deviceId, threadId);
  const openImagePreview = useCallback((src: string, name: string) => {
    setPreviewImage({ src, name });
  }, []);

  const openLocalFile = useCallback(
    (path: string) => {
      setActionError("");
      void relay
        .sendRequest("file.open", { path }, deviceId)
        .catch((error) => {
          setActionError(nestedErrorMessage(error));
        });
    },
    [deviceId, relay.sendRequest],
  );

  const selectedSession = historySession || session;
  const sessionDefaultsRef = useRef({
    model: selectedSession?.model || "",
    reasoningEffort: selectedSession?.reasoningEffort || "",
  });
  sessionDefaultsRef.current = {
    model: selectedSession?.model || "",
    reasoningEffort: selectedSession?.reasoningEffort || "",
  };
  const {
    catalog: runtimeCatalog,
    loading: catalogLoading,
    error: catalogError,
    reload: reloadCatalog,
  } = useRuntimeCatalog(relay, deviceId, selectedSession?.modelProvider || undefined);
  const selectedRuntimeModel =
    runtimeCatalog?.models.find((model) => model.id === modelId) || null;
  const canSendImages = modelSupportsImages(selectedRuntimeModel);
  const timelineGroups = useMemo(() => groupTimelineEntries(items), [items]);
  const latestActivityGroupKey = useMemo(() => {
    for (let index = timelineGroups.length - 1; index >= 0; index -= 1) {
      const group = timelineGroups[index];
      if (group.kind === "activity") return group.key;
    }
    return null;
  }, [timelineGroups]);
  const changeSummary = useMemo(() => summarizeLatestChanges(items), [items]);
  const running = Boolean(activeTurnId) || isActiveSession(selectedSession);
  const hasVisibleAgentText =
    Object.values(streams).some((text) => text.trim().length > 0) ||
    items.some((entry) => {
      if (entry.completedAtMs || entry.item?.type !== "agentMessage") return false;
      return String(entry.item?.text || "").trim().length > 0;
    });
  const showTurnPending = (sending || running) && !hasVisibleAgentText;

  const flushPendingDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      window.clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    const streamDeltas = pendingStreamDeltasRef.current;
    const outputDeltas = pendingOutputDeltasRef.current;
    pendingStreamDeltasRef.current = new Map();
    pendingOutputDeltasRef.current = new Map();
    if (streamDeltas.size > 0) {
      setStreams((previous) => {
        const next = { ...previous };
        for (const [itemId, delta] of streamDeltas) {
          next[itemId] = `${next[itemId] || ""}${delta}`;
        }
        return next;
      });
    }
    if (outputDeltas.size > 0) {
      setOutputs((previous) => {
        const next = { ...previous };
        for (const [itemId, delta] of outputDeltas) {
          next[itemId] = `${next[itemId] || ""}${delta}`;
        }
        return next;
      });
    }
  }, []);

  const scheduleDeltaFlush = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) return;
    deltaFlushTimerRef.current = window.setTimeout(() => {
      deltaFlushTimerRef.current = null;
      flushPendingDeltas();
    }, 50);
  }, [flushPendingDeltas]);

  const discardPendingDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      window.clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    pendingStreamDeltasRef.current.clear();
    pendingOutputDeltasRef.current.clear();
  }, []);

  const upsertItem = useCallback((entry: CodexItemEntry) => {
    setItems((previous) => {
      const item = entry.item || {};
      const itemId = String(item.id || "");
      const clientId = item.clientId ? String(item.clientId) : "";
      let next = previous;
      if (clientId) {
        next = next.filter(
          (existing) =>
            !(String(existing.item.id || "").startsWith("local-") &&
              String(existing.item.clientId || "") === clientId),
        );
      }
      const index = next.findIndex((existing) => String(existing.item.id || "") === itemId);
      if (index < 0) return [...next, entry];
      const copy = [...next];
      copy[index] = { ...copy[index], ...entry };
      return copy;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadingRef.current = true;
    setLoading(true);
    setLoadError("");
    discardPendingDeltas();
    setItems([]);
    setStreams({});
    setOutputs({});
    setApprovals([]);
    setActiveTurnId(null);
    setHistorySession(null);
    setHistoryCursor(null);
    setLoadingOlder(false);
    loadingOlderRef.current = false;
    nearBottomRef.current = true;
    setAtBottom(true);

    void relay
      .sendRequest<HistoryResult>(
        "session.history",
        { threadId, limit: 100 },
        deviceId,
      )
      .then((result) => {
        if (cancelled) return;
        setItems(result.items || []);
        setApprovals(result.approvals || []);
        setHistorySession(result.session);
        setHistoryCursor(result.nextCursor || null);
        const turns = Array.isArray(result.turns) ? result.turns : [];
        setActiveTurnId(activeTurnFrom(turns));
      })
      .catch((error) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (cancelled) return;
        loadingRef.current = false;
        setLoading(false);
        if (refreshPendingRef.current) {
          refreshPendingRef.current = false;
          void refreshLatestRef.current();
        }
      });

    return () => {
      cancelled = true;
    };
  }, [deviceId, discardPendingDeltas, loadAttempt, threadId, relay.sendRequest]);

  useEffect(
    () => () => discardPendingDeltas(),
    [deviceId, discardPendingDeltas, threadId],
  );

  useEffect(() => {
    const previous = previousRelayStatusRef.current;
    previousRelayStatusRef.current = relay.status;
    if (previous !== "open" && relay.status === "open" && loadError) {
      setLoadAttempt((attempt) => attempt + 1);
    }
  }, [loadError, relay.status]);

  useEffect(() => {
    const wasOnline = previousConnectorOnlineRef.current;
    previousConnectorOnlineRef.current = connectorOnline;
    if (wasOnline || !connectorOnline) return;
    if (loadError) setLoadAttempt((attempt) => attempt + 1);
    if (catalogError) reloadCatalog();
    if (
      actionError === "No online Codex connector is available" ||
      actionError === "The selected Codex connector is offline"
    ) {
      setActionError("");
    }
  }, [actionError, catalogError, connectorOnline, loadError, reloadCatalog]);

  useEffect(() => {
    setComposer(readDraft(currentDraftKey));
  }, [currentDraftKey]);

  useEffect(() => {
    setImages((previous) => {
      for (const image of previous) {
        URL.revokeObjectURL(image.previewUrl);
        objectUrlsRef.current.delete(image.previewUrl);
      }
      return [];
    });
    setImageUrls({});
    setPreviewImage(null);
    loadedImagePathsRef.current.clear();
  }, [deviceId, threadId]);

  useEffect(() => {
    if (!previewImage) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [previewImage]);

  useEffect(() => {
    return () => {
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
      objectUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const stored = readSessionSettings(currentSettingsKey);
    setPermissionMode(
      isPermissionMode(stored.permissionMode) ? stored.permissionMode : "auto-review",
    );
  }, [currentSettingsKey]);

  useEffect(() => {
    const stored = readSessionSettings(currentSettingsKey);
    const sessionDefaults = sessionDefaultsRef.current;
    const preferred = readPreferredModel(deviceId);
    const savedModel = runtimeCatalog?.models.find(
      (model) => model.id === stored.model,
    );
    const sessionModel = runtimeCatalog?.models.find(
      (entry) => entry.id === sessionDefaults.model,
    );
    const preferredModel = preferred
      ? runtimeCatalog?.models.find((entry) => entry.id === preferred.modelId)
      : null;
    const model =
      savedModel ||
      sessionModel ||
      preferredModel ||
      runtimeCatalog?.models.find((entry) => entry.id === runtimeCatalog.defaultModel) ||
      runtimeCatalog?.models[0] ||
      null;
    const savedEffort = model?.reasoningEfforts.find(
      (effort) => effort.id === stored.reasoningEffort,
    );
    const sessionEffort = model?.reasoningEfforts.find(
      (effort) => effort.id === sessionDefaults.reasoningEffort,
    );
    const preferredEffort =
      preferredModel?.id === model?.id &&
      model?.reasoningEfforts.some((effort) => effort.id === preferred?.reasoningEffort)
        ? preferred?.reasoningEffort
        : null;
    setModelId(model?.id || stored.model || "");
    setEffortId(
      savedEffort?.id ||
      sessionEffort?.id ||
      preferredEffort ||
      defaultEffortFor(model) ||
      stored.reasoningEffort ||
      "",
    );
  }, [currentSettingsKey, deviceId, runtimeCatalog]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 44), 160);
    textarea.style.height = `${nextHeight}px`;
  }, [composer]);

  useEffect(() => {
    for (const entry of items) {
      for (const image of extractUserImages(entry.item)) {
        if (!image.path || loadedImagePathsRef.current.has(image.path)) continue;
        loadedImagePathsRef.current.add(image.path);
        void relay
          .sendRequest<UploadedAttachment>(
            "attachment.read",
            { path: image.path },
            deviceId,
          )
          .then((result) => {
            setImageUrls((previous) => ({
              ...previous,
              [image.path]: `data:${result.mediaType};base64,${result.dataBase64}`,
            }));
          })
          .catch(() => {
            // The placeholder remains visible when a historical attachment is gone.
          });
      }
    }
  }, [deviceId, items, relay.sendRequest]);

  const loadOlder = useCallback(async () => {
    if (!historyCursor || loading || loadingOlderRef.current) return;
    const viewport = scrollRef.current;
    const previousHeight = viewport?.scrollHeight || 0;
    const previousTop = viewport?.scrollTop || 0;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setActionError("");
    try {
      const result = await relay.sendRequest<HistoryResult>(
        "session.history",
        { threadId, limit: 100, cursor: historyCursor },
        deviceId,
      );
      setItems((previous) => {
        const seen = new Set(previous.map((entry) => String(entry.item?.id || "")));
        const older = (result.items || []).filter(
          (entry) => !seen.has(String(entry.item?.id || "")),
        );
        return [...older, ...previous];
      });
      setHistoryCursor(result.nextCursor || null);
      window.requestAnimationFrame(() => {
        if (!viewport) return;
        viewport.scrollTop = previousTop + (viewport.scrollHeight - previousHeight);
      });
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [deviceId, historyCursor, loading, relay.sendRequest, threadId]);

  const refreshLatest = useCallback(async () => {
    if (loadingRef.current) {
      refreshPendingRef.current = true;
      return;
    }
    if (refreshInFlightRef.current) {
      refreshPendingRef.current = true;
      return;
    }
    const target = currentThreadRef.current;
    refreshInFlightRef.current = true;
    try {
      const result = await relay.sendRequest<HistoryResult>(
        "session.history",
        { threadId, limit: 100 },
        deviceId,
      );
      if (
        currentThreadRef.current.deviceId !== target.deviceId ||
        currentThreadRef.current.threadId !== target.threadId
      ) {
        return;
      }
      const latestItems = result.items || [];
      setItems((previous) => mergeLatestItems(previous, latestItems));
      discardPendingDeltas();
      setStreams((previous) => {
        const next = { ...previous };
        for (const entry of latestItems) {
          if (entry.item?.type !== "agentMessage") continue;
          const itemId = String(entry.item.id || "");
          if (!itemId) continue;
          if (entry.completedAtMs) delete next[itemId];
          else if (typeof entry.item.text === "string") next[itemId] = entry.item.text;
        }
        return next;
      });
      setOutputs((previous) => {
        const next = { ...previous };
        for (const entry of latestItems) {
          if (entry.item?.type !== "commandExecution") continue;
          const itemId = String(entry.item.id || "");
          if (!itemId) continue;
          if (entry.completedAtMs) delete next[itemId];
          else if (typeof entry.item.aggregatedOutput === "string") {
            next[itemId] = entry.item.aggregatedOutput;
          }
        }
        return next;
      });
      setApprovals(result.approvals || []);
      setHistorySession(result.session);
      setActiveTurnId(activeTurnFrom(Array.isArray(result.turns) ? result.turns : []));
      setLoadError("");
    } catch (error) {
      if (
        currentThreadRef.current.deviceId === target.deviceId &&
        currentThreadRef.current.threadId === target.threadId
      ) {
        setActionError(nestedErrorMessage(error));
      }
    } finally {
      refreshInFlightRef.current = false;
      if (refreshPendingRef.current) {
        refreshPendingRef.current = false;
        void refreshLatestRef.current();
      }
    }
  }, [deviceId, discardPendingDeltas, relay.sendRequest, threadId]);

  refreshLatestRef.current = () => void refreshLatest();

  useEffect(() => {
    if (relay.syncEpoch === syncEpochRef.current) return;
    syncEpochRef.current = relay.syncEpoch;
    void refreshLatest();
  }, [refreshLatest, relay.syncEpoch]);

  useEffect(() => {
    if (!session) return;
    setHistorySession((previous) => (previous ? { ...previous, ...session } : session));
  }, [session]);

  useEffect(() => {
    return relay.subscribe((event: RelayClientEvent) => {
      if (event.deviceId && event.deviceId !== deviceId) return;
      if (event.threadId && event.threadId !== threadId) return;

      if (event.kind === "approval.requested") {
        const approval = event.payload as ApprovalView;
        setApprovals((previous) =>
          previous.some((entry) => entry.approvalKey === approval.approvalKey)
            ? previous
            : [...previous, approval],
        );
        return;
      }

      if (event.kind === "approval.resolved") {
        const payload = event.payload as { approvalKey?: string };
        if (payload.approvalKey) {
          setApprovals((previous) =>
            previous.filter((entry) => entry.approvalKey !== payload.approvalKey),
          );
        }
        return;
      }

      if (event.kind !== "codex.notification") return;
      const payload = event.payload as NotificationPayload;
      const params = payload.params || {};
      if (params.threadId && String(params.threadId) !== threadId) return;

      if (payload.method === "item/started" && params.item) {
        upsertItem({
          turnId: String(params.turnId || ""),
          item: params.item,
          startedAtMs: Number(params.startedAtMs || Date.now()),
          sender: params.sender || null,
        });
        return;
      }

      if (payload.method === "item/completed" && params.item) {
        const itemId = String(params.item.id || "");
        pendingStreamDeltasRef.current.delete(itemId);
        pendingOutputDeltasRef.current.delete(itemId);
        upsertItem({
          turnId: String(params.turnId || ""),
          item: params.item,
          startedAtMs: params.startedAtMs ? Number(params.startedAtMs) : null,
          completedAtMs: Number(params.completedAtMs || Date.now()),
          sender: params.sender || null,
        });
        if (params.item.type === "agentMessage") {
          setStreams((previous) => {
            const next = { ...previous };
            delete next[itemId];
            return next;
          });
        }
        if (params.item.type === "commandExecution") {
          setOutputs((previous) => {
            const next = { ...previous };
            delete next[itemId];
            return next;
          });
        }
        return;
      }

      if (payload.method === "item/agentMessage/delta") {
        const itemId = String(params.itemId || "");
        if (!itemId) return;
        pendingStreamDeltasRef.current.set(
          itemId,
          `${pendingStreamDeltasRef.current.get(itemId) || ""}${String(params.delta || "")}`,
        );
        scheduleDeltaFlush();
        return;
      }

      if (payload.method === "item/commandExecution/outputDelta") {
        const itemId = String(params.itemId || "");
        if (!itemId) return;
        pendingOutputDeltasRef.current.set(
          itemId,
          `${pendingOutputDeltasRef.current.get(itemId) || ""}${String(params.delta || "")}`,
        );
        scheduleDeltaFlush();
        return;
      }

      if (payload.method === "turn/started") {
        if (params.turn?.id) setActiveTurnId(String(params.turn.id));
        return;
      }

      if (payload.method === "turn/completed") {
        flushPendingDeltas();
        setActiveTurnId(null);
        return;
      }

      if (payload.method === "error" || payload.method === "warning") {
        setActionError(nestedErrorMessage(params.message ?? params.error ?? params));
      }
    });
  }, [
    deviceId,
    flushPendingDeltas,
    relay.subscribe,
    scheduleDeltaFlush,
    threadId,
    upsertItem,
  ]);

  const updateAtBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
    nearBottomRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    nearBottomRef.current = true;
    setAtBottom(true);
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element || !nearBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
    setAtBottom(true);
  }, [items, streams, approvals, loading]);

  useEffect(() => {
    if (loading || !historyCursor) return;
    const element = scrollRef.current;
    if (!element) return;
    if (element.scrollHeight <= element.clientHeight + 80) void loadOlder();
  }, [historyCursor, items.length, loadOlder, loading]);

  const updateComposer = useCallback((value: string) => {
    setComposer(value);
    writeDraft(currentDraftKey, value);
  }, [currentDraftKey]);

  function persistRuntimeSettings(next: StoredSessionSettings): void {
    writeSessionSettings(currentSettingsKey, next);
  }

  async function applySessionSettings(next: StoredSessionSettings): Promise<void> {
    try {
      const result = await relay.sendRequest<{
        applied: boolean;
        session?: SessionSummary;
      }>(
        "session.settings",
        {
          threadId,
          model: next.model || undefined,
          reasoningEffort: next.model && next.reasoningEffort ? next.reasoningEffort : undefined,
          permissionMode: next.permissionMode,
        },
        deviceId,
      );
      if (result.session) {
        const updatedSession = result.session;
        setHistorySession((previous) =>
          previous ? { ...previous, ...updatedSession } : updatedSession,
        );
      }
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    }
  }

  function chooseModel(nextModelId: string, nextEffortId: string): void {
    setModelId(nextModelId);
    setEffortId(nextEffortId);
    const next = {
      model: nextModelId,
      reasoningEffort: nextEffortId,
      permissionMode,
    };
    persistRuntimeSettings(next);
    void applySessionSettings(next);
  }

  function chooseEffort(nextEffortId: string): void {
    setEffortId(nextEffortId);
    const next = {
      model: modelId,
      reasoningEffort: nextEffortId,
      permissionMode,
    };
    persistRuntimeSettings(next);
    void applySessionSettings(next);
  }

  function choosePermission(nextPermissionMode: PermissionMode): void {
    setPermissionMode(nextPermissionMode);
    const next = {
      model: modelId,
      reasoningEffort: effortId,
      permissionMode: nextPermissionMode,
    };
    persistRuntimeSettings(next);
    void applySessionSettings(next);
  }

  function toggleTakeover(): void {
    const next = !takeover;
    setTakeover(next);
    writeTakeoverPreference(next);
    if (next) setActionError("");
  }

  function openImagePicker(): void {
    if (!canSendImages) {
      setActionError(
        "当前模型不支持图片输入；请在“模型 / 推理强度”里切换到带“图片”标记的模型。",
      );
      return;
    }
    imageInputRef.current?.click();
  }

  async function addImages(fileList: FileList | File[] | null): Promise<void> {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    if (!canSendImages) {
      setActionError(
        "当前模型不支持图片输入；请在“模型 / 推理强度”里切换到带“图片”标记的模型。",
      );
      return;
    }

    const room = MAX_IMAGES_PER_MESSAGE - images.length;
    if (room <= 0) {
      setActionError(`每条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片。`);
      return;
    }

    setActionError("");
    for (const originalFile of files.slice(0, room)) {
      let file: File;
      let mediaType: string;
      try {
        const prepared = await prepareImageForUpload(originalFile);
        file = prepared.file;
        mediaType = prepared.mediaType;
      } catch (error) {
        setActionError(nestedErrorMessage(error));
        continue;
      }

      const name = imageFileName(file, mediaType);
      const localId = createId();
      const previewUrl = URL.createObjectURL(file);
      objectUrlsRef.current.add(previewUrl);
      setImages((previous) => [
        ...previous,
        {
          localId,
          previewUrl,
          path: "",
          name,
          mediaType,
          size: file.size,
          status: "uploading",
        },
      ]);

      try {
        const dataBase64 = await fileToBase64(file);
        const uploaded = await relay.sendRequest<MessageAttachment>(
          "attachment.upload",
          { name, mediaType, dataBase64 },
          deviceId,
        );
        if (
          currentThreadRef.current.deviceId !== deviceId ||
          currentThreadRef.current.threadId !== threadId
        ) {
          URL.revokeObjectURL(previewUrl);
          objectUrlsRef.current.delete(previewUrl);
          return;
        }
        setImages((previous) =>
          previous.map((image) =>
            image.localId === localId
              ? { ...image, ...uploaded, status: "ready", error: undefined }
              : image,
          ),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setImages((previous) =>
          previous.map((image) =>
            image.localId === localId ? { ...image, status: "error", error: message } : image,
          ),
        );
        setActionError(message);
      }
    }
    if (files.length > room) {
      setActionError(`每条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片。`);
    }
  }

  function pasteImages(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    const files = clipboardImageFiles(event.clipboardData);
    if (files.length === 0) return;
    if (!event.clipboardData.getData("text/plain")) event.preventDefault();
    void addImages(files);
  }

  function removeImage(localId: string): void {
    const target = images.find((image) => image.localId === localId);
    if (target) {
      URL.revokeObjectURL(target.previewUrl);
      objectUrlsRef.current.delete(target.previewUrl);
    }
    setImages((previous) => previous.filter((image) => image.localId !== localId));
  }

  async function sendMessage(): Promise<void> {
    const text = composer.trim();
    const readyImages = images.filter((image) => image.status === "ready");
    if ((!text && readyImages.length === 0) || sending || readOnly) return;
    if (!takeover) {
      setActionError("Takeover 已关闭；开启后才能发送消息。");
      return;
    }
    if (readyImages.length !== images.length) {
      setActionError("图片还在上传或上传失败，请处理后再发送。");
      return;
    }
    const clientMessageId = createId();
    const localId = `local-${clientMessageId}`;
    const content: Record<string, unknown>[] = [];
    if (text) content.push({ type: "text", text });
    for (const image of readyImages) {
      content.push({
        type: "localImage",
        path: image.path,
        name: image.name,
        mediaType: image.mediaType,
        size: image.size,
      });
      loadedImagePathsRef.current.add(image.path);
      setImageUrls((previous) => ({ ...previous, [image.path]: image.previewUrl }));
    }
    updateComposer("");
    setSending(true);
    setActionError("");
    nearBottomRef.current = true;
    setAtBottom(true);
    setItems((previous) => [
      ...previous,
      {
        turnId: "local",
        startedAtMs: Date.now(),
        item: {
          id: localId,
          type: "userMessage",
          clientId: clientMessageId,
          content,
        },
        sender: viewer,
      },
    ]);
    try {
      const result = await relay.sendRequest<MessageSendResult>(
        "message.send",
        {
          threadId,
          text,
          clientMessageId,
          attachments: readyImages.map(({ path: imagePath, name, mediaType, size }) => ({
            path: imagePath,
            name,
            mediaType,
            size,
          })),
          model: modelId || undefined,
          reasoningEffort: modelId && effortId ? effortId : undefined,
          permissionMode,
        },
        deviceId,
      );
      const turnId = String(result.turn?.id || "");
      if (turnId) setActiveTurnId(turnId);
      setImages([]);
    } catch (error) {
      setItems((previous) =>
        previous.filter((entry) => String(entry.item.id) !== localId),
      );
      updateComposer(text);
      setActionError(nestedErrorMessage(error));
    } finally {
      setSending(false);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }

  async function startBackgroundFromComposer(): Promise<void> {
    const text = composer.trim();
    if (!text || readOnly || startingBackground) return;
    if (images.length > 0) {
      setActionError("后台子任务暂不支持图片；请先发送图片任务，或移除图片后转后台。");
      return;
    }
    setStartingBackground(true);
    setActionError("");
    try {
      const job = await relay.sendRequest<JobView>(
        "job.start",
        {
          threadId,
          kind: "subagent",
          prompt: text,
          writeAccess: permissionMode !== "request-approval",
          allowGptUsage: false,
        },
        deviceId,
      );
      updateComposer("");
      setTerminalOpen(false);
      setJobsOpen(true);
      setActionError(job.status === "running" ? "" : job.error || "后台任务未启动");
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    } finally {
      setStartingBackground(false);
    }
  }

  async function stopTurn(): Promise<void> {
    if (stopping) return;
    setActionError("");
    setStopping(true);
    try {
      let turnId = activeTurnId;
      if (!turnId) {
        const result = await relay.sendRequest<HistoryResult>(
          "session.history",
          { threadId, limit: 20 },
          deviceId,
        );
        turnId = activeTurnFrom(Array.isArray(result.turns) ? result.turns : []);
        if (turnId) setActiveTurnId(turnId);
      }
      if (!turnId) {
        throw new Error("当前任务仍在运行，但尚未同步到可中断的回合；请稍后重试。");
      }
      await relay.sendRequest(
        "turn.interrupt",
        { threadId, turnId },
        deviceId,
      );
      setActiveTurnId(null);
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    } finally {
      setStopping(false);
    }
  }

  async function decideApproval(
    approval: ApprovalView,
    decision: ApprovalDecision,
  ): Promise<void> {
    if (readOnly) {
      setActionError("只读共享不能处理审批。");
      return;
    }
    setBusyApproval(approval.approvalKey);
    setActionError("");
    try {
      await relay.sendRequest(
        "approval.respond",
        { approvalKey: approval.approvalKey, decision, threadId },
        deviceId,
      );
      setApprovals((previous) =>
        previous.filter((entry) => entry.approvalKey !== approval.approvalKey),
      );
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    } finally {
      setBusyApproval(null);
    }
  }

  const statusText = running
    ? "运行中"
    : selectedSession?.status?.type === "systemError"
      ? "异常"
      : "空闲";
  const readOnly = session?.permission === "view";
  const hasComposerDraft = Boolean(composer.trim()) || images.length > 0;
  const showStopButton = running && !hasComposerDraft && !readOnly;

  async function renameCurrentSession(): Promise<void> {
    if (!selectedSession || readOnly) return;
    const next = window.prompt(
      "输入新的会话名称",
      selectedSession.name || sessionTitle(selectedSession),
    );
    if (next === null) return;
    const name = next.trim();
    if (!name || name === (selectedSession.name || "").trim()) return;
    setActionError("");
    try {
      const renamed = await relay.sendRequest<SessionSummary>(
        "session.rename",
        { threadId, name },
        deviceId,
      );
      setHistorySession((previous) => previous ? { ...previous, ...renamed } : renamed);
    } catch (error) {
      setActionError(nestedErrorMessage(error));
    }
  }

  return (
    <section className={classNames("chat-view", terminalOpen && "terminal-open", jobsOpen && "jobs-open")}>
      <header className="chat-head">
        <button className="icon-button mobile-back" onClick={onBack} title="返回会话列表" aria-label="返回会话列表">
          <ArrowLeft size={20} />
        </button>
        <div className="chat-title-block">
          <div className="chat-title-row"><h1>{sessionTitle(selectedSession)}</h1></div>
          <div className="chat-subtitle chat-status-line">
            <span className={running ? "status-dot online" : "status-dot"} />
            <span>{statusText}</span>
            {selectedSession?.cwd ? <span>{shortPath(selectedSession.cwd)}</span> : null}
            {modelId ? (
              <span>
                {modelLabel(runtimeCatalog, modelId)}
                {effortId ? ` · ${effortLabel(effortId)}` : ""}
              </span>
            ) : selectedSession?.model ? (
              <span>{selectedSession.model}</span>
            ) : null}
          </div>
        </div>
        {!readOnly && selectedSession ? (
          <button
            type="button"
            className="icon-button"
            onClick={() => void renameCurrentSession()}
            title="重命名会话"
            aria-label="重命名会话"
          >
            <Pencil size={17} />
          </button>
        ) : null}
        <button
          type="button"
          className={classNames("icon-button chat-terminal-button", terminalOpen && "active")}
          onClick={() => {
            setJobsOpen(false);
            setTerminalOpen((open) => !open);
          }}
          disabled={readOnly}
          title={readOnly ? "只读共享不能打开命令行" : terminalOpen ? "收起命令行" : "打开命令行"}
          aria-label={terminalOpen ? "收起命令行" : "打开命令行"}
          aria-pressed={terminalOpen}
        >
          <SquareTerminal size={18} />
        </button>
        <button
          type="button"
          className={classNames("icon-button chat-jobs-button", jobsOpen && "active")}
          onClick={() => {
            setTerminalOpen(false);
            setJobsOpen((open) => !open);
          }}
          title={jobsOpen ? "收起后台任务" : "打开后台任务"}
          aria-label={jobsOpen ? "收起后台任务" : "打开后台任务"}
          aria-pressed={jobsOpen}
        >
          <ListChecks size={18} />
        </button>
        {onHandoff ? (
          <button
            type="button"
            className="icon-button"
            onClick={onHandoff}
            title="跨机交接"
            aria-label="跨机交接"
          >
            <ArrowRightLeft size={18} />
          </button>
        ) : null}
        {onShare ? (
          <button
            type="button"
            className="icon-button"
            onClick={onShare}
            title="共享会话"
            aria-label="共享会话"
          >
            <Share2 size={18} />
          </button>
        ) : null}
        <details className="chat-info-menu">
          <summary className="icon-button" title="会话信息" aria-label="会话信息">
            <Info size={18} />
          </summary>
          <div className="chat-info-panel">
            <div className="chat-info-heading">会话信息</div>
            <div className="chat-info-row"><span>状态</span><strong>{statusText}</strong></div>
            <div className="chat-info-row"><span>设备</span><strong>{deviceName || deviceId}</strong></div>
            <div className="chat-info-row"><span>工作区</span><strong>{selectedSession?.cwd || "未知"}</strong></div>
            <div className="chat-info-row"><span>模型</span><strong>{modelId ? modelLabel(runtimeCatalog, modelId) : selectedSession?.model || "默认"}</strong></div>
            <div className="chat-info-row"><span>推理强度</span><strong>{effortId ? effortLabel(effortId) : selectedSession?.reasoningEffort || "默认"}</strong></div>
            <div className="chat-info-row"><span>审批权限</span><strong>{permissionLabel(permissionMode)}</strong></div>
            <div className="chat-info-row"><span>提供方</span><strong>{selectedSession?.modelProvider || "Codex"}</strong></div>
            <div className="chat-info-row"><span>会话 ID</span><code>{threadId}</code></div>
          </div>
        </details>
      </header>

      <div className="chat-scroll-wrap">
        <div
          className="message-scroll"
          ref={scrollRef}
          onScroll={(event) => {
            updateAtBottom();
            if (event.currentTarget.scrollTop < 80) void loadOlder();
          }}
        >
          {loading && items.length === 0 ? (
            <div className="chat-skeleton" role="status" aria-label="正在读取会话历史">
              <div className="skeleton-line short" />
              <div className="skeleton-line" />
              <div className="skeleton-line medium" />
              <div className="skeleton-gap" />
              <div className="skeleton-line long" />
              <div className="skeleton-line" />
            </div>
          ) : null}
          {loadError ? <div className="error-banner">{loadError}</div> : null}
          {historyCursor && !loading ? (
            <button
              className="load-older"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? <LoaderCircle size={14} className="spin" /> : null}
              {loadingOlder ? "正在加载更早消息" : "加载更早消息"}
            </button>
          ) : null}
          {!loading && items.length === 0 && !loadError ? (
            <div className="chat-empty">
              <h3>会话是空的</h3>
              <p>在下面输入任务，Codex 会在工作机开始执行。</p>
            </div>
          ) : null}
          {timelineGroups.map((group) => {
            if (group.kind === "activity") {
              return (
                <ActivityGroup
                  key={group.key}
                  entries={group.entries}
                  streams={streams}
                  outputs={outputs}
                  live={
                    running &&
                    group.key === latestActivityGroupKey &&
                    (!activeTurnId || group.entries.some((entry) => entry.turnId === activeTurnId))
                  }
                  onPreviewImage={openImagePreview}
                  onOpenFile={openLocalFile}
                />
              );
            }
            const entry = group.entry;
            const itemId = String(entry.item.id || "");
            return (
              <ItemView
                key={itemId || `${entry.turnId}-${entry.startedAtMs}`}
                entry={entry}
                streamText={streams[itemId]}
                commandOutput={outputs[itemId]}
                imageUrls={imageUrls}
                onPreviewImage={openImagePreview}
                onOpenFile={openLocalFile}
              />
            );
          })}
          {showTurnPending ? (
            <div className="turn-pending" role="status" aria-live="polite">
              <span className="turn-pending-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span>Codex 正在处理…</span>
            </div>
          ) : null}
          {approvals.map((approval) => (
            <ApprovalCard
              key={approval.approvalKey}
              approval={approval}
              busy={busyApproval === approval.approvalKey}
              onDecision={(decision) => void decideApproval(approval, decision)}
            />
          ))}
        </div>
        {!atBottom ? (
          <button type="button" className="scroll-bottom" onClick={scrollToBottom}>
            <ArrowDown size={13} />
            回到底部
          </button>
        ) : null}
      </div>

      <footer className="composer-shell">
        {readOnly ? (
          <div className="notice-banner">只读共享：可以查看会话和运行输出，但不能发送消息、审批或操作终端。</div>
        ) : null}
        {notice ? <div className="notice-banner">{notice}</div> : null}
        {actionError ? <div className="error-banner compact">{actionError}</div> : null}
        {changeSummary ? (
          <div className="composer-change-row">
            <ChangeSummaryPill
              summary={changeSummary}
              onReview={() => setReviewChangesOpen(true)}
            />
          </div>
        ) : null}
        <div className="chat-composer-card">
          <input
            ref={imageInputRef}
            className="visually-hidden"
            type="file"
            accept="image/*,.heic,.heif"
            multiple
            onChange={(event) => {
              void addImages(event.target.files);
              event.target.value = "";
            }}
            tabIndex={-1}
            aria-hidden="true"
          />
          {images.length > 0 ? (
            <div className="composer-attachments" aria-label="待发送图片">
              {images.map((image) => (
                <div
                  className={classNames(
                    "composer-attachment",
                    image.status === "error" && "has-error",
                  )}
                  key={image.localId}
                >
                  <button
                    type="button"
                    className="composer-attachment-preview"
                    onClick={() => openImagePreview(image.previewUrl, image.name)}
                    title={`查看原图 ${image.name}`}
                    aria-label={`查看原图 ${image.name}`}
                  >
                    <img src={image.previewUrl} alt={image.name} />
                  </button>
                  {image.status === "uploading" ? (
                    <span className="composer-attachment-state">
                      <LoaderCircle size={13} className="spin" /> 上传中
                    </span>
                  ) : null}
                  {image.status === "error" ? (
                    <span className="composer-attachment-state">上传失败</span>
                  ) : null}
                  <button
                    type="button"
                    className="composer-attachment-remove"
                    onClick={() => removeImage(image.localId)}
                    title="移除图片"
                    aria-label={`移除 ${image.name}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            className="chat-composer-input"
            value={composer}
            readOnly={readOnly}
            onChange={(event) => updateComposer(event.target.value)}
            onPaste={pasteImages}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (readOnly) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void sendMessage();
              }
            }}
            placeholder={
              readOnly
                ? "只读共享：无发送权限"
                : running
                ? "任务运行中：继续发送会引导当前任务"
                : !takeover
                  ? "只读模式 - 开启接管后可发送消息"
                  : "Message Codex..."
            }
            rows={1}
            aria-label="消息输入框"
          />
          <div className="composer-toolbar">
            <button
              type="button"
              className={classNames(
                "composer-image",
                runtimeCatalog && !canSendImages && "is-unsupported",
              )}
              onClick={openImagePicker}
              disabled={readOnly}
              title={
                canSendImages
                  ? "添加图片"
                  : "当前模型不支持图片，切换到带“图片”标记的模型"
              }
              aria-label="添加图片"
            >
              <Paperclip size={17} />
            </button>
            <RuntimeSettingsBar
              catalog={runtimeCatalog}
              catalogLoading={catalogLoading}
              catalogError={catalogError}
              modelId={modelId}
              effortId={effortId}
              permissionMode={permissionMode}
              running={running}
              onModelChange={chooseModel}
              onEffortChange={chooseEffort}
              onPermissionChange={choosePermission}
              onReloadCatalog={reloadCatalog}
            />
            <div className="composer-toolbar-spacer" />
            <div className="composer-toolbar-actions">
              <button
                type="button"
                className="composer-background"
                disabled={startingBackground || readOnly || !composer.trim() || images.length > 0}
                onClick={() => void startBackgroundFromComposer()}
                title="将输入内容作为后台 AI 子任务运行，不新建会话"
                aria-label="转后台运行"
              >
                {startingBackground ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <ListChecks size={15} />
                )}
              </button>
              <button
                type="button"
                className={classNames("takeover-toggle", takeover && "is-on")}
                role="switch"
                aria-checked={takeover}
                onClick={toggleTakeover}
                disabled={readOnly}
                title={
                  takeover
                    ? "接管已开启，可发送消息"
                    : "接管已关闭；开启后才能发送消息"
                }
              >
                <span className="takeover-switch" aria-hidden="true"><span /></span>
                <span>Takeover</span>
              </button>
              <span className="composer-toolbar-divider" aria-hidden="true" />
              {showStopButton ? (
                <button
                  type="button"
                  className="composer-stop"
                  onClick={() => void stopTurn()}
                  disabled={stopping}
                  title="停止当前任务"
                  aria-label="停止当前任务"
                >
                  {stopping ? (
                    <LoaderCircle size={15} className="spin" />
                  ) : (
                    <Square size={14} fill="currentColor" />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  className="composer-send"
                  disabled={
                    sending ||
                    readOnly ||
                    !takeover ||
                    images.some((image) => image.status === "uploading") ||
                    (!composer.trim() && !images.some((image) => image.status === "ready"))
                  }
                  onClick={() => void sendMessage()}
                  title={
                    takeover
                      ? running
                        ? "发送并引导当前任务"
                        : "发送"
                      : "开启 Takeover 后发送"
                  }
                  aria-label={running ? "发送并引导当前任务" : "发送"}
                >
                  {sending ? (
                    <LoaderCircle size={16} className="spin" />
                  ) : (
                    <ArrowUp size={17} />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </footer>
      {previewImage ? (
        <div
          className="image-preview"
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览：${previewImage.name}`}
          onClick={(event) => {
            if (event.target === event.currentTarget) setPreviewImage(null);
          }}
        >
          <button
            type="button"
            className="image-preview-close"
            onClick={() => setPreviewImage(null)}
            title="关闭预览"
            aria-label="关闭图片预览"
            autoFocus
          >
            <X size={20} />
          </button>
          <img src={previewImage.src} alt={previewImage.name} />
        </div>
      ) : null}
      {jobsOpen ? (
        <Suspense fallback={<div className="terminal-loading">正在加载后台任务…</div>}>
          <JobsPanel
            relay={relay}
            deviceId={deviceId}
            threadId={threadId}
            title={sessionTitle(selectedSession)}
            defaultProvider={
              runtimeCatalog?.providers?.find(
                (provider) => provider.id === "deepseek" && provider.available,
              )?.id || selectedSession?.modelProvider
            }
            defaultModel={
              (runtimeCatalog?.providers?.find(
                (provider) => provider.id === "deepseek" && provider.available,
              )?.id || selectedSession?.modelProvider) === selectedSession?.modelProvider
                ? modelId
                : undefined
            }
            defaultEffort={
              (runtimeCatalog?.providers?.find(
                (provider) => provider.id === "deepseek" && provider.available,
              )?.id || selectedSession?.modelProvider) === selectedSession?.modelProvider
                ? effortId
                : undefined
            }
            defaultWriteAccess={permissionMode !== "request-approval"}
            readOnly={readOnly}
            onClose={() => setJobsOpen(false)}
          />
        </Suspense>
      ) : null}
      {terminalOpen ? (
        <Suspense fallback={<div className="terminal-loading">正在加载终端…</div>}>
          <TerminalPanel
            relay={relay}
            deviceId={deviceId}
            threadId={threadId}
            title={sessionTitle(selectedSession)}
            onClose={() => setTerminalOpen(false)}
          />
        </Suspense>
      ) : null}
      {reviewChangesOpen && changeSummary ? (
        <FileChangesSheet
          summary={changeSummary}
          onClose={() => setReviewChangesOpen(false)}
        />
      ) : null}
    </section>
  );
}
